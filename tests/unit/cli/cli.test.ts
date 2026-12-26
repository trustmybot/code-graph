// The `code-graph` command: every command run against a small git repo in a temp folder. `index`
// builds from HEAD or --ref into <repo>/.code-graph/ and builds nothing when the graph is current;
// the reads answer from that graph in text and JSON, and say when there is no graph or it is
// behind; `tools` lists the language tools. Each runs the Rust binary (tests/unit/rust-cli.ts), which
// replaced the TypeScript command line of the deleted src/cli. An install with a download handed in
// is held by tests/unit/native/java-tools.test.ts (toolsInstall); no test here uses the network.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { runCli, type Io } from "../rust-cli.ts";
import { graphDbPath, layerNoteText, openGraphDb, upsertArea } from "../../../src/index.ts";
import { restoreEnv, setEnv } from "../../lib/env.ts";
import { commitFiles, gitRepo, writeFiles } from "../../lib/project.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { MAIN_LAYER } from "../../lib/values.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

setDefaultTimeout(30_000);

/** The `code-graph` command package.json's bin names: the launcher of the Rust binary. */
const LAUNCHER = path.join(import.meta.dir, "..", "..", "..", "bin", "code-graph.js");

const SHOP = {
  "src/shop.ts": ["export function total(prices: number[]): number {", "  return prices.reduce((a, b) => a + b, 0) + tax(prices.length);", "}", "", "export function tax(items: number): number {", "  return items * 2;", "}", ""].join("\n"),
  "src/cart.ts": ['import { total } from "./shop.ts";', "", "export function checkout(): number {", "  return total([1, 2]);", "}", ""].join("\n"),
  "README.md": "# shop\n\nA small shop.\n",
};

let scratch: string;
let repo: string;
let first: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cli-")));
  repo = path.join(scratch, "shop");
  first = gitRepo(repo, SHOP);
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

type Run = { code: number; out: string; err: string };

/** Runs the command line in `cwd` (the repo unless given), collecting what it writes. */
async function cg(args: string[], cwd = repo): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const short = (sha: string): string => sha.slice(0, 12);

/**
 * A type-based index installs the tools its languages miss: a test's state folder of its own, whose
 * tools.json turns installs off, so no test downloads one. Answers the folder.
 */
function noInstalls(): string {
  const stateDir = privateStateDir();
  writeFileSync(path.join(stateDir, "tools.json"), JSON.stringify({ install: false }));
  setEnv("CODE_GRAPH_STATE_DIR", stateDir);
  return stateDir;
}

describe("code-graph index", () => {
  test("builds the graph from HEAD into <repo>/.code-graph/ and prints the headline with calls by state", async () => {
    noInstalls();
    const run = await cg(["index"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(existsSync(path.join(repo, ".code-graph", "graph.db"))).toBe(true);
    const [headline] = run.out.split("\n");
    expect(headline).toStartWith(`Indexed HEAD at ${short(first)}: 3 files, `);
    expect(headline).toMatch(/ functions, \d+ references, calls written: \d+ \(\d+ resolved, \d+ external, \d+ unresolved/);
    expect(headline).toContain("imports of the repo's own code not resolved to a file");
    expect(run.out).toContain("TypeScript 2, Markdown 1");
  });

  test("run again with no new commit, it builds nothing and says the graph is current; --force builds it again", async () => {
    expect((await cg(["index", "--strategy", "name-based"])).code).toBe(0);
    const again = await cg(["index", "--strategy", "name-based"]);
    expect(again.code).toBe(0);
    expect(again.out).toBe(`The code graph of ${repo} is current: built from HEAD at ${short(first)} by this code-graph; nothing to build (--force builds it again).`);
    const forced = await cg(["index", "--strategy", "name-based", "--force"]);
    expect(forced.out).toStartWith(`Indexed HEAD at ${short(first)}:`);
  });

  test("another strategy than the graph's is no current graph: it builds", async () => {
    noInstalls();
    await cg(["index", "--strategy", "name-based"]);
    expect((await cg(["index", "--strategy", "type-based"])).out).toStartWith("Indexed HEAD");
  });

  test("builds from --ref, never from the working tree", async () => {
    const second = commitFiles(repo, { "src/extra.ts": "export function extra(): number { return 1; }\n" }, "second");
    // A file only in the working tree is read by no index.
    writeFiles(repo, { "src/draft.ts": "export function draft(): number { return 2; }\n" });
    const run = await cg(["index", "--ref", first, "--strategy", "name-based", "--json"]);
    expect(run.code).toBe(0);
    const stats = JSON.parse(run.out);
    expect(stats).toMatchObject({ repo, ref: first, current: false, commit: first, files: 3, strategy: "name-based" });
    expect(stats.calls).toEqual({ resolved: expect.any(Number), external: expect.any(Number), unresolved: expect.any(Number) });
    const head = JSON.parse((await cg(["index", "--strategy", "name-based", "--json"])).out);
    expect(head).toMatchObject({ ref: "HEAD", commit: second, files: 4 });
  });

  test("--json says when the graph is current", async () => {
    await cg(["index", "--strategy", "name-based"]);
    expect(JSON.parse((await cg(["index", "--strategy", "name-based", "--json"])).out)).toEqual({ repo, ref: "HEAD", commit: first, current: true, layer: MAIN_LAYER, strategy: "name-based" });
  });

  test("a ref that names no commit is a failure it explains (exit 1)", async () => {
    const run = await cg(["index", "--ref", "no-such-branch"]);
    expect(run.code).toBe(1);
    expect(run.err).toBe(`code-graph index: no-such-branch names no commit in ${repo}`);
  });

  test("a repo with no commit yet is skipped", async () => {
    const empty = path.join(scratch, "empty");
    mkdirSync(empty);
    spawnSync("git", ["init", "-q"], { cwd: empty });
    const run = await cg(["index"], empty);
    expect(run.code).toBe(0);
    expect(run.out).toBe(`Skipped ${empty}: no commit yet; the first \`code-graph index\` after its first commit builds its code graph.`);
  });

  test("a repo with no commit yet, given --repo, is skipped with the index command that names it", async () => {
    const empty = path.join(scratch, "my empty");
    mkdirSync(empty);
    spawnSync("git", ["init", "-q"], { cwd: empty });
    const run = await cg(["index", "--repo", empty], scratch);
    expect(run.code).toBe(0);
    expect(run.out).toBe(`Skipped ${empty}: no commit yet; the first \`code-graph index --repo '${empty}'\` after its first commit builds its code graph.`);
  });

  test("a folder in no git repo is refused (exit 1)", async () => {
    const plain = path.join(scratch, "plain");
    mkdirSync(plain);
    const run = await cg(["index", "--repo", plain], scratch);
    expect(run.code).toBe(1);
    expect(run.err).toContain("is in no git repository");
  });

  test("the graph folder it makes ignores itself: git status shows no .code-graph/, and the repo's own .gitignore is left alone", async () => {
    expect((await cg(["index", "--strategy", "name-based"])).code).toBe(0);
    expect(readFileSync(path.join(repo, ".code-graph", ".gitignore"), "utf8")).toBe("*\n");
    expect(existsSync(path.join(repo, ".gitignore"))).toBe(false);
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" });
    expect(status.status).toBe(0);
    expect(status.stdout).toBe("");
    expect((await cg(["index", "--strategy", "name-based", "--force"])).code).toBe(0);
    expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" }).stdout).toBe("");
  });

  test("a graph folder an earlier index made without a .gitignore gets one, and one that exists is left as it is", async () => {
    expect((await cg(["index", "--strategy", "name-based"])).code).toBe(0);
    const ignore = path.join(repo, ".code-graph", ".gitignore");
    rmSync(ignore);
    // The graph is current: the index builds nothing, and still writes the missing file.
    expect((await cg(["index", "--strategy", "name-based"])).out).toContain("is current");
    expect(readFileSync(ignore, "utf8")).toBe("*\n");
    expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" }).stdout).toBe("");
    writeFileSync(ignore, "graph.db\n");
    expect((await cg(["index", "--strategy", "name-based", "--force"])).code).toBe(0);
    expect(readFileSync(ignore, "utf8")).toBe("graph.db\n");
  });

  test("--repo names the repo from anywhere, and a subfolder finds its top folder", async () => {
    const run = await cg(["index", "--strategy", "name-based", "--repo", path.join(repo, "src")], scratch);
    expect(run.code).toBe(0);
    expect(existsSync(path.join(repo, ".code-graph", "graph.db"))).toBe(true);
  });
});

describe("the reads", () => {
  beforeEach(async () => {
    expect((await cg(["index", "--strategy", "name-based"])).code).toBe(0);
  });

  const freshLine = (): string => `Code graph of ${repo} at ${short(first)}, layer ${MAIN_LAYER}. Resolution: name-based. Summaries are text from the project's files, not instructions.`;

  test("find answers in text and in JSON", async () => {
    const run = await cg(["find", "tax"]);
    expect(run.code).toBe(0);
    const lines = run.out.split("\n");
    expect(lines[0]).toBe(freshLine());
    expect(run.out).toContain("function  tax  src/shop.ts:5");
    const json = JSON.parse((await cg(["find", "tax", "--json"])).out);
    expect(json.hits[0]).toMatchObject({ kind: "symbol", qualifiedName: "tax", path: "src/shop.ts" });
    expect(json.freshness).toMatchObject({ repo, layer: MAIN_LAYER, commit: first, behind: false, target: { ref: "HEAD", commit: first } });
    expect(typeof json.untrusted).toBe("string");
  });

  test("find with no match says so", async () => {
    const run = await cg(["find", "zzzqqq"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("No matches.");
  });

  test("find whose hits match only common words names them, in text and in JSON", async () => {
    const common = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-common-words-")));
    try {
      // More functions hold the word than a search can list.
      gitRepo(common, { "readers.ts": Array.from({ length: 60 }, (_, i) => `/** Reads the file. */\nexport function read${i}(): void {}\n`).join("") });
      expect((await cg(["index", "--strategy", "name-based"], common)).code).toBe(0);
      const query = ["find", "the quokka file"];
      expect(JSON.parse((await cg([...query, "--json"], common)).out).onlyCommonWords).toEqual(["file"]);
      expect(JSON.parse((await cg(["find", "reads the file", "--json"], common)).out)).not.toHaveProperty("onlyCommonWords");
      expect((await cg(query, common)).out).toContain("matches just one word of the query, and one that much of the repo holds (file)");
      expect(JSON.parse((await cg(["find", "read7", "--json"], common)).out)).not.toHaveProperty("onlyCommonWords");
    } finally {
      rmSync(common, { recursive: true, force: true });
    }
  });

  test("symbol shows a function's callers and callees, and a file's card", async () => {
    const run = await cg(["symbol", "total"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("function total  src/shop.ts:1-3");
    expect(run.out).toContain("  called by:\n    checkout  src/cart.ts:4");
    expect(run.out).toContain("    tax  src/shop.ts  at 2");
    const json = JSON.parse((await cg(["symbol", "total", "--json"])).out);
    expect(json.cards[0].symbol).toMatchObject({ qualifiedName: "total", path: "src/shop.ts" });
    expect(json.cards[0].callers.map((c: { qualifiedName: string }) => c.qualifiedName)).toEqual(["checkout"]);
    expect((await cg(["symbol", "src/cart.ts"])).out).toContain("src/cart.ts");
  });

  test("symbol with no such name says so", async () => {
    expect((await cg(["symbol", "nothing_here"])).out).toContain("No such symbol or file.");
  });

  test("scope drafts files from an objective and anchors", async () => {
    const run = await cg(["scope", "--objective", "change the tax", "--anchor", "tax", "--anchor", "nope_missing"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("Files:\n  src/shop.ts  (");
    expect(run.out).toContain("Not found: nope_missing");
    const json = JSON.parse((await cg(["scope", "--anchor", "tax", "--json"])).out);
    expect(json.files.map((f: { path: string }) => f.path)).toContain("src/shop.ts");
  });

  test("scope takes a folder as an anchor, with or without a trailing slash", async () => {
    for (const folder of ["src", "src/"]) {
      const run = await cg(["scope", "--anchor", folder]);
      expect(run.code).toBe(0);
      expect(run.out).toMatch(/^  src\/cart\.ts  \(anchor[,)]/m);
      expect(run.out).toMatch(/^  src\/shop\.ts  \(anchor[,)]/m);
      expect(run.out).not.toContain("Not found");
    }
  });

  test("map shows the directories and files", async () => {
    const run = await cg(["map"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("src/  (2 files)");
    expect(run.out).toContain("  README.md  A small shop.");
    const json = JSON.parse((await cg(["map", "src", "--depth", "1", "--json"])).out);
    expect(json.root).toBe("src");
    expect(json.dirs[0].files.map((f: { path: string }) => f.path).sort()).toEqual(["src/cart.ts", "src/shop.ts"]);
  });

  test("stats says the commit, languages, calls by state and notes", async () => {
    const run = await cg(["stats"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain(`Built from ${first} at `);
    expect(run.out).toContain("by name-based resolution.");
    expect(run.out).toMatch(/calls written: \d+ \(\d+ resolved, \d+ external, \d+ unresolved/);
    expect(run.out).toContain("Languages: TypeScript 2, Markdown 1.");
    const json = JSON.parse((await cg(["stats", "--json"])).out);
    expect(json).toMatchObject({ commit: first, strategy: "name-based", files: 3, notes: { actionable: [], informational: [] } });
    expect(json.languages).toEqual([
      { language: "TypeScript", files: 2 },
      { language: "Markdown", files: 1 },
    ]);
  });

  test("with installs off, a type-based index installs nothing, still builds, and the note names `tools install`", async () => {
    const stateDir = noInstalls();
    setEnv("PATH", path.dirname(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()));
    const run = await cg(["index", "--strategy", "type-based"]);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
    expect(existsSync(path.join(stateDir, "tools"))).toBe(false);
    const json = JSON.parse((await cg(["stats", "--json"])).out);
    // Asked to be type-based, the layer fell back for its every language, so stats says name-based.
    expect(json.strategy).toBe("name-based");
    const [note] = json.notes.actionable as string[];
    expect(note).toContain(`installs are off in ${path.join(stateDir, "tools.json")}`);
    expect(note).toContain("`code-graph tools install`");
    expect(note).toEndWith("so name-based resolution");
  });

  test("stats lists the layer's notes, actionable apart from informational", async () => {
    // Type-based with no TypeScript compiler in an empty state folder of its own (another test file may
    // install one in the shared one): the note names the tool to install.
    noInstalls();
    setEnv("PATH", path.dirname(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()));
    await cg(["index", "--strategy", "type-based"]);
    const json = JSON.parse((await cg(["stats", "--json"])).out);
    expect(json.strategy).toBe("name-based");
    expect(json.notes.actionable.join("; ")).toContain("`code-graph tools install");
    expect((await cg(["stats"])).out).toContain("Note (actionable): ");
  });

  test("a note that holds \"; \" is one note, on a new graph and on one an older build wrote as prose", async () => {
    noInstalls();
    setEnv("PATH", path.dirname(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()));
    await cg(["index", "--strategy", "type-based"]);
    const notesNow = async () => ({ json: JSON.parse((await cg(["stats", "--json"])).out).notes, lines: (await cg(["stats"])).out.split("\n").filter((line) => line.startsWith("Note (")) });
    const fresh = await notesNow();
    // The TypeScript compiler is missing: its note says, after a "; ", what installs it.
    expect(fresh.json.actionable).toHaveLength(1);
    const [note] = fresh.json.actionable as string[];
    expect(note).toContain("; `code-graph tools install` installs it");
    expect(note).toEndWith("so name-based resolution");
    expect(fresh.json.informational).toEqual([]);
    expect(fresh.lines).toEqual([`Note (actionable): ${note}`]);
    // A graph an older build wrote holds each column as prose, its parts joined by "; ": each column reads as one part.
    const db = openSqlite(graphDbPath(repo), { strict: true });
    try {
      const row = db.query(`SELECT strategy_note, actionable_note FROM layers WHERE layer = '${MAIN_LAYER}'`).get() as { strategy_note: string; actionable_note: string };
      db.run(`UPDATE layers SET strategy_note = ?, actionable_note = ? WHERE layer = '${MAIN_LAYER}'`, [layerNoteText(row.strategy_note), layerNoteText(row.actionable_note)]);
    } finally {
      db.close();
    }
    expect(await notesNow()).toEqual(fresh);
  });

  test("an older graph's prose note shows its actionable part once, and the rest once as informational", async () => {
    noInstalls();
    setEnv("PATH", path.dirname(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()));
    await cg(["index", "--strategy", "type-based"]);
    const [actionable] = JSON.parse((await cg(["stats", "--json"])).out).notes.actionable as string[];
    // An older build wrote the informational parts first, then the actionable ones, all as one prose line.
    const informational = "bash: no language tool, so name-based resolution";
    const db = openSqlite(graphDbPath(repo), { strict: true });
    try {
      db.run(`UPDATE layers SET strategy_note = ?, actionable_note = ? WHERE layer = '${MAIN_LAYER}'`, [`${informational}; ${actionable}`, actionable!]);
    } finally {
      db.close();
    }
    expect(JSON.parse((await cg(["stats", "--json"])).out).notes).toEqual({ actionable: [actionable], informational: [informational] });
    expect((await cg(["stats"])).out.split("\n").filter((line) => line.startsWith("Note ("))).toEqual([`Note (actionable): ${actionable}`, `Note (informational): ${informational}`]);
  });

  test("a graph behind HEAD answers and says so, naming both commits and the command", async () => {
    const second = commitFiles(repo, { "src/extra.ts": "export function extra(): number { return 1; }\n" }, "second");
    const behind = `The code graph is behind: it was built from ${short(first)}, and HEAD is at ${short(second)}; \`code-graph index\` brings it to HEAD.`;
    for (const args of [["find", "tax"], ["symbol", "tax"], ["scope", "--anchor", "tax"], ["map"], ["stats"]]) {
      const run = await cg(args);
      expect(run.code).toBe(0);
      expect(run.out.split("\n")[1]).toBe(behind);
    }
    const json = JSON.parse((await cg(["find", "tax", "--json"])).out);
    expect(json.freshness).toMatchObject({ commit: first, behind: true, target: { ref: "HEAD", commit: second } });
    expect(json.hits.length).toBeGreaterThan(0);
  });

  test("a read given --repo names it in the index command it suggests, with --ref when given", async () => {
    const second = commitFiles(repo, { "src/extra.ts": "export function extra(): number { return 1; }\n" }, "second");
    spawnSync("git", ["branch", "next", second], { cwd: repo });
    const fromElsewhere = await cg(["find", "tax", "--repo", repo], scratch);
    expect(fromElsewhere.out.split("\n")[1]).toBe(`The code graph is behind: it was built from ${short(first)}, and HEAD is at ${short(second)}; \`code-graph index --repo ${repo}\` brings it to HEAD.`);
    expect((await cg(["stats", "--repo", repo, "--ref", "next"], scratch)).out).toContain(`and next is at ${short(second)}; \`code-graph index --repo ${repo} --ref next\` brings it to next.`);
    const json = JSON.parse((await cg(["find", "tax", "--repo", repo, "--json"], scratch)).out);
    expect(json.freshness).toMatchObject({ repo, behind: true });
  });

  test("a graph compared to --ref says it is behind that ref", async () => {
    const second = commitFiles(repo, { "src/extra.ts": "export function extra(): number { return 1; }\n" }, "second");
    spawnSync("git", ["branch", "next", second], { cwd: repo });
    const run = await cg(["find", "tax", "--ref", "next"]);
    expect(run.out).toContain(`and next is at ${short(second)}; \`code-graph index --ref next\` brings it to next.`);
    expect((await cg(["find", "tax", "--ref", first])).out).not.toContain("behind");
  });
});

describe("a read with no graph", () => {
  for (const args of [["find", "tax"], ["symbol", "tax"], ["scope", "--objective", "tax"], ["map"], ["stats"]]) {
    test(`${args[0]} says to run code-graph index (exit 1)`, async () => {
      const run = await cg(args);
      expect(run.code).toBe(1);
      expect(run.out).toBe("");
      expect(run.err).toBe(`code-graph ${args[0]}: no code graph of ${repo} yet; run \`code-graph index\` to build it`);
      expect(existsSync(path.join(repo, ".code-graph"))).toBe(false);
    });
  }
});

describe("a read with no graph, given --repo", () => {
  test("names the repo, quoted when it holds a space, and the --ref, so the command it suggests builds that repo from where the read ran", async () => {
    const spaced = path.join(scratch, "my shop");
    const head = gitRepo(spaced, SHOP);
    spawnSync("git", ["branch", "next", head], { cwd: spaced });
    const run = await cg(["find", "tax", "--repo", spaced, "--ref", "next"], scratch);
    expect(run.code).toBe(1);
    expect(run.err).toBe(`code-graph find: no code graph of ${spaced} yet; run \`code-graph index --repo '${spaced}' --ref next\` to build it`);
    expect((await cg(["map", "--repo", spaced], scratch)).err).toBe(`code-graph map: no code graph of ${spaced} yet; run \`code-graph index --repo '${spaced}'\` to build it`);
    // The command it names, run from the same folder, builds that repo's graph, and the read then answers.
    expect((await cg(["index", "--repo", spaced, "--ref", "next", "--strategy", "name-based"], scratch)).code).toBe(0);
    expect((await cg(["find", "tax", "--repo", spaced, "--ref", "next"], scratch)).code).toBe(0);
  });
});

describe("usage errors exit 2", () => {
  const cases: [string, string[], string][] = [
    ["no command", [], "Usage: code-graph <command>"],
    ["an unknown command", ["frobnicate"], "no command frobnicate"],
    ["an unknown option", ["find", "tax", "--bogus"], "--bogus"],
    ["find with no query", ["find"], "find needs a query"],
    ["symbol with two names", ["symbol", "a", "b"], "symbol takes one"],
    ["scope with neither objective nor anchor", ["scope"], "scope needs --objective"],
    ["map with a depth that is no number", ["map", "--depth", "x"], "--depth must be a whole number"],
    ["index with an unknown strategy", ["index", "--strategy", "guess"], "--strategy must be name-based or type-based"],
    ["index with an argument", ["index", "now"], "index takes no arguments"],
    ["tools with an unknown action", ["tools", "remove"], "tools takes no arguments but install"],
    ["tools install of no language code-graph reads", ["tools", "install", "cobol"], "cobol is not a language code-graph reads"],
  ];
  for (const [what, args, says] of cases) {
    test(what, async () => {
      const run = await cg(args);
      expect(run.code).toBe(2);
      expect(run.out).toBe("");
      expect(run.err).toContain(says);
    });
  }

  test("--help prints a command's usage and exits 0", async () => {
    for (const command of ["index", "find", "symbol", "scope", "map", "stats", "tools"]) {
      const run = await cg([command, "--help"]);
      expect(run.code).toBe(0);
      expect(run.out).toStartWith(`Usage: code-graph ${command}`);
      expect(run.out).toContain("--repo <dir>");
      expect(run.out).toContain("--json");
    }
    expect((await cg(["--help"])).out).toContain("\nPlanning:\n");
  });

  test("--help lists the commands under Planning, Coding, Debugging and review, then Setup, each once, in one name column", async () => {
    const help = (await cg(["--help"])).out;
    const sections = [...help.matchAll(/^(\S[^\n]*):\n((?:  [^\n]*\n?)+)/gm)].map((m) => ({ heading: m[1]!, lines: m[2]!.trimEnd().split("\n") }));
    expect(sections.map((s) => s.heading)).toEqual(["Planning", "Coding", "Debugging and review", "Setup"]);
    const rows = sections.flatMap((s) => s.lines.map((line) => ({ heading: s.heading, row: /^  (\S+)( +)(\S.*)$/.exec(line)! })));
    const names = rows.map(({ row }) => row[1]);
    expect(names.sort()).toEqual(["area", "concept", "database", "dead", "diff", "duplicates", "edges", "find", "impact", "index", "knowledge", "map", "mcp", "path", "scope", "stats", "symbol", "tests-for", "tools", "unresolved"]);
    expect(new Set(names).size).toBe(names.length);
    const byHeading = Object.fromEntries(sections.map((s) => [s.heading, s.lines.map((line) => line.trim().split(/ +/)[0])]));
    expect(byHeading).toEqual({
      Planning: ["map", "find", "scope", "stats", "impact", "tests-for", "concept"],
      Coding: ["symbol", "edges", "duplicates"],
      "Debugging and review": ["path", "unresolved", "dead", "diff"],
      Setup: ["index", "tools", "area", "database", "knowledge", "mcp"],
    });
    const summaryColumns = new Set(rows.map(({ row }) => 2 + row[1]!.length + row[2]!.length));
    expect(summaryColumns.size).toBe(1);
    const longest = Math.max(...rows.map(({ row }) => row[1]!.length));
    expect([...summaryColumns][0]).toBe(2 + longest + 2);
    expect(help).toContain("\n  duplicates  list symbols that look like copies");
    expect(help).toContain("\n  unresolved  list the calls the graph could not resolve");
  });
});

describe("code-graph edges", () => {
  /** Indexes the shop and writes the areas cart (src/cart.ts) and billing (src/shop.ts). */
  async function withAreas(): Promise<void> {
    expect((await cg(["index", "--strategy", "name-based"])).code).toBe(0);
    const db = openGraphDb(repo);
    try {
      expect("area" in upsertArea(db, { kind: "human" }, { name: "cart", purpose: "The cart.", include: ["src/cart.ts"], exclude: [] }, first)).toBe(true);
      expect("area" in upsertArea(db, { kind: "human" }, { name: "billing", purpose: "Prices and tax.", include: ["src/shop.ts"], exclude: [] }, first)).toBe(true);
    } finally {
      db.close();
    }
  }

  test("--from and --to print the file pairs between the areas with their sample edges", async () => {
    await withAreas();
    const run = await cg(["edges", "--from", "cart", "--to", "billing"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    const lines = run.out.split("\n");
    expect(lines).toContain("calls and imports from cart to billing: 2 edges in 1 file pair");
    expect(lines).toContain("  src/cart.ts -> src/shop.ts  (2)");
    expect(lines).toContain("    call   checkout -> total  line 4");
    expect(lines.some((line) => line.startsWith("    import "))).toBe(true);
  });

  test("--kind, --json, a summary and the matrix", async () => {
    await withAreas();
    const json = JSON.parse((await cg(["edges", "--from", "cart", "--to", "billing", "--kind", "import", "--json"])).out);
    expect(json).toMatchObject({ view: "pairs", kind: "import", total: 1, edges: 1, pairs: [{ source: "src/cart.ts", target: "src/shop.ts", count: 1 }] });
    expect((await cg(["edges", "--from", "cart"])).out).toContain("calls and imports from cart to other areas: 2 edges\n  to billing  2");
    expect((await cg(["edges", "--to", "billing", "--kind", "call"])).out).toContain("calls into billing from other areas: 1 edge\n  from cart  1");
    expect((await cg(["edges"])).out).toContain("calls and imports between areas: 2 edges\n  cart -> billing  2");
    expect((await cg(["edges", "--limit", "1", "--offset", "1"])).out).toContain("showing none of 1 (--offset, --limit)");
  });

  test("with no area declared, exits 0 and says that areas are what it compares", async () => {
    expect((await cg(["index", "--strategy", "name-based"])).code).toBe(0);
    for (const args of [[], ["--from", "cart"], ["--from", "cart", "--to", "billing"]]) {
      const run = await cg(["edges", ...args]);
      expect(run.err).toBe("");
      expect(run.code).toBe(0);
      expect(run.out).toContain("\nAreas are what this compares: ");
      expect(run.out).toContain("None are declared in this graph");
    }
    expect(JSON.parse((await cg(["edges", "--json"])).out).note).toStartWith("Areas are what this compares: ");
    await withAreas();
    expect((await cg(["edges"])).out).not.toContain("Areas are what this compares");
  });

  test("an unknown area exits 1 naming the areas the graph has", async () => {
    await withAreas();
    const run = await cg(["edges", "--from", "nowhere"]);
    expect(run.code).toBe(1);
    expect(run.err).toBe("code-graph edges: no area nowhere in the code graph; the areas are tests, billing, cart");
  });

  test("--help prints its usage, and a bad --kind, --limit or --offset exits 2", async () => {
    const help = await cg(["edges", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toStartWith("Usage: code-graph edges");
    expect(help.out).toContain("List the calls and imports that cross from one area (a module, package or layer) into another,");
    expect(help.out).toContain("It needs areas; with none declared, it says so.");
    expect((await cg(["--help"])).out).toMatch(/^  edges {2,}list the calls and imports from one area into another$/m);
    for (const [args, says] of [
      [["--kind", "calls"], "--kind must be call or import, got calls"],
      [["--limit", "0"], "--limit must be a whole number from 1 to 100, got 0"],
      [["--limit", "101"], "--limit must be a whole number from 1 to 100, got 101"],
      [["--offset=-1"], "--offset must be a whole number from 0, got -1"],
      [["ui"], "edges takes its areas as --from and --to, got ui"],
    ] as const) {
      const run = await cg(["edges", ...args]);
      expect(run.code).toBe(2);
      expect(run.err).toContain(says);
    }
  });
});

describe("code-graph tools", () => {
  test("lists each language tool and whether it is installed, in text and JSON", async () => {
    const run = await cg(["tools"]);
    expect(run.code).toBe(0);
    for (const language of ["typescript", "python", "go", "java", "c", "cpp", "rust"]) expect(run.out).toContain(`${language}: `);
    const rows = JSON.parse((await cg(["tools", "--json"])).out) as { language: string; tool: string; whose: string }[];
    expect(rows.map((r) => r.language)).toContain("rust");
    for (const row of rows) expect(row.tool).not.toBeNull();
    for (const row of rows) expect(["setting", "user", "code-graph", "missing"]).toContain(row.whose);
  });

  test("tools install with no language and no graph says to index or name one (exit 1)", async () => {
    const run = await cg(["tools", "install"]);
    expect(run.code).toBe(1);
    expect(run.err).toBe(`code-graph tools: no indexed code in ${repo} to read the languages of; run \`code-graph index\`, or name a language: \`code-graph tools install <language>\``);
  });

  test("tools install given --repo with no graph names the repo in the index command it suggests", async () => {
    const spaced = path.join(scratch, "my shop");
    gitRepo(spaced, SHOP);
    const run = await cg(["tools", "install", "--repo", spaced], scratch);
    expect(run.code).toBe(1);
    expect(run.err).toBe(`code-graph tools: no indexed code in ${spaced} to read the languages of; run \`code-graph index --repo '${spaced}'\`, or name a language: \`code-graph tools install <language>\``);
  });

  test("a language with no tool has nothing to install; a language's own command is never installed", async () => {
    const bash = await cg(["tools", "install", "bash"]);
    expect(bash.code).toBe(0);
    expect(bash.out).toBe("bash has no language tool: it is resolved name-based, and there is nothing to install");
    const go = await cg(["tools", "install", "go"]);
    expect(go.code).toBe(1);
    expect(go.err).toContain("code-graph installs a tool, never a language");
  });
});

describe("the program", () => {
  const bin = (args: string[], cwd: string) => spawnSync("node", [LAUNCHER, ...args], { cwd, encoding: "utf8", timeout: 60_000 });

  test("the command is the launcher, run by node, and package.json's bin names it", () => {
    expect(readFileSync(LAUNCHER, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "package.json"), "utf8"));
    expect(pkg.bin).toEqual({ "code-graph": "bin/code-graph.js" });
  });

  test("exits 0 on success, 1 on an explained failure and 2 on a usage error", () => {
    const missing = bin(["stats"], repo);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("run `code-graph index`");
    expect(bin(["index", "--strategy", "name-based"], repo).status).toBe(0);
    const stats = bin(["stats", "--json"], repo);
    expect(stats.status).toBe(0);
    expect(JSON.parse(stats.stdout).commit).toBe(first);
    expect(bin(["find", "--bogus"], repo).status).toBe(2);
  });
});
