// An answer over the cap (CODE_GRAPH.md, "Answers and the Code page"): it is valid JSON whatever the
// tool, a row that is only possible goes before a sure one, and what was left out is counted. Each
// tool that answers in lists is asked over a made-up repo large enough to pass the cap, or with
// lists too few to, and tests-for over 130 and 280 test files of each kind.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Actor, openGraphDb, parseAnchor, upsertArea, upsertConcept } from "../../src/index.ts";
import { GraphSession } from "../../src/mcp/index.ts";
import { commitFiles, gitRepo } from "../lib/project.ts";
import { runCli } from "./rust-cli.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const ACTOR: Actor = { kind: "human" };
const ANSWER_CAP = 20_000;
const lines = (...l: string[]): string => `${l.join("\n")}\n`;
const number = (i: number): string => String(i).padStart(3, "0");
const times = <T>(n: number, of: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => of(i));

/** `plain` has one definition; `quick` may be the library's or this file's, so a use of it is only possible. */
const COMPAT = lines("try:", "    from fastlib import quick", "except ImportError:", "    def quick(x):", "        return x", "def plain(): return 1");

/** `count` test files that surely reach `plain`, and as many that may reach `quick`. */
function testFiles(count: number): Record<string, string> {
  const files: Record<string, string> = { "compat.py": COMPAT };
  for (let i = 0; i < count; i++) {
    files[`tests/test_sure_${number(i)}.py`] = lines("from compat import plain", `def test_sure_${number(i)}():`, "    assert plain() == 1");
    files[`tests/test_maybe_${number(i)}.py`] = lines("from compat import quick", `def test_maybe_${number(i)}():`, "    assert quick(1) == 1");
  }
  return files;
}

const LONG = "with_a_name_long_enough_to_fill_an_answer_".repeat(4);
const WIDE = 130;
const LEVELS = 7;
const step = (level: number, side: string): string => `step_${level}_${side}_${LONG}`;

/** A repo whose every list is long: names, callers, copies, unused code, missing names, folders, areas and call paths. */
function wideFiles(): Record<string, string> {
  const files = testFiles(WIDE);
  for (let i = 0; i < WIDE; i++) {
    const n = number(i);
    files[`${LONG}${n}/part.py`] = lines(
      "from compat import plain, quick",
      `def caller_${LONG}${n}():`,
      `    missing_${LONG}${n}()`,
      "    quick(1)",
      "    return plain()",
      `caller_${LONG}${n}()`,
      `def copied_${LONG}${number(i >> 1)}(a, b): return a`,
      `def unused_${LONG}${n}(): return ${i}`,
    );
  }
  // Two ways at each level, so the paths from the first to the last are more than an answer lists.
  const chain = [`def start_${LONG}():`, `    ${step(0, "a")}()`, `    ${step(0, "b")}()`];
  for (let level = 0; level < LEVELS; level++) {
    for (const side of ["a", "b"]) {
      chain.push(`def ${step(level, side)}():`);
      chain.push(...(level + 1 < LEVELS ? ["a", "b"].map((next) => `    ${step(level + 1, next)}()`) : ["    finish()"]));
    }
  }
  files["chain.py"] = lines(...chain, "def finish(): return 1");
  return files;
}

let scratch: string;
const repos: Record<string, string> = {};

type Answer = { text: string; json: Record<string, any> };

async function ask(repo: string, tool: string, args: Record<string, unknown>): Promise<Answer> {
  const result = await new GraphSession(repo).call(tool, args);
  const text = (result.content[0] as { text: string }).text;
  expect(result.isError, text).not.toBe(true);
  return { text, json: JSON.parse(text) };
}

async function cg(repo: string, ...args: string[]): Promise<string> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo });
  expect(code, err.join("\n")).toBe(0);
  return out.join("\n");
}

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-long-answers-")));
  for (const count of [3, 130, 280]) {
    const repo = path.join(scratch, String(count));
    repos[count] = repo;
    gitRepo(repo, testFiles(count));
    await cg(repo, "index", "--strategy", "name-based");
  }
  const wide = path.join(scratch, "wide");
  repos.wide = wide;
  gitRepo(wide, { "seed.py": "def seed(): return 1\n" });
  const commit = commitFiles(wide, wideFiles(), "the wide code");
  await cg(wide, "index", "--strategy", "name-based");
  const db = openGraphDb(wide);
  try {
    for (const [name, include] of [["callers", `${LONG}*/**`], ["shared", "compat.py"]] as const) {
      expect("area" in upsertArea(db, ACTOR, { name, purpose: `The ${name}.`, include: [include], exclude: [] }, commit)).toBe(true);
    }
    for (let i = 0; i < WIDE; i++) {
      const name = `area ${number(i)}`;
      expect("area" in upsertArea(db, ACTOR, { name, purpose: `${name} is one of many.`, include: [`${LONG}${number(i)}/**`], exclude: [] }, commit)).toBe(true);
      upsertConcept(db, ACTOR, { name: `concept ${number(i)}`, kind: "rule", body: "It holds. ".repeat(40), anchors: [parseAnchor("compat.py#plain")] }, { repoDir: wide, commit });
    }
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("tests-for with many sure and many possible tests", () => {
  const names = ["plain", "quick"];

  test.each([130, 280])("%d of each: a sure test is left out only once no possible one is shown", async (count) => {
    const { text, json } = await ask(repos[count]!, "code_graph_tests_for", { names, limit: 500 });
    expect(text.length).toBeLessThanOrEqual(ANSWER_CAP);
    expect(json.answer_cut).toContain('"possibleTests"');
    expect(json.tests.length + (json.testMore ?? 0)).toBe(count);
    expect(json.possibleTests.length + json.possibleTestMore).toBe(count);
    if (json.tests.length < count) expect(json.possibleTests).toEqual([]);
    expect(json.tests.length).toBeGreaterThan(110);
    expect(json.symbols).toHaveLength(2);
  });

  test("possibleTests has a limit, 50 unless given, and counts the rest; the sure tests have none", async () => {
    const read = async (...args: string[]) => JSON.parse(await cg(repos[130]!, "tests-for", ...names, "--json", ...args));
    const byDefault = await read();
    expect([byDefault.tests.length, byDefault.possibleTests.length, byDefault.possibleTestMore]).toEqual([130, 50, 80]);
    const two = await read("--limit", "2");
    expect([two.tests.length, two.possibleTests.length, two.possibleTestMore]).toEqual([130, 2, 128]);
    expect("possibleTestMore" in (await read("--limit", "130"))).toBe(false);
    const { json } = await ask(repos[3]!, "code_graph_tests_for", { names, limit: 1 });
    expect([json.possibleTests.length, json.possibleTestMore]).toEqual([1, 2]);
    expect(await cg(repos[3]!, "tests-for", ...names, "--limit", "1")).toMatch(/Possible tests \(3\):\n.*test_maybe_000.*\n  …and 2 more; pass a higher --limit\./);
  });

  test("an answer with nothing left out has no field that says so", async () => {
    const { json } = await ask(repos[3]!, "code_graph_tests_for", { names });
    expect(Object.keys(json)).toEqual(["symbols", "tests", "possibleTests", "misses", "freshness", "untrusted"]);
  });
});

describe("every tool that answers in lists, over the cap", () => {
  const START = `start_${LONG}`;
  /** The arguments that make each tool's answer pass the cap in the wide repo. */
  const OVER: Record<string, Record<string, unknown>> = {
    code_graph_map: {},
    code_graph_find: { query: "caller", k: 50 },
    code_graph_symbol: { name: "plain" },
    code_graph_scope: { anchors: ["plain", "quick"], k: 50 },
    code_graph_unresolved: { by: "name", limit: 100 },
    code_graph_duplicates: { by: "name", limit: 100 },
    code_graph_dead: { limit: 200 },
    code_graph_impact: { name: "compat.py", include_possible: true, limit: 500 },
    code_graph_tests_for: { names: ["plain", "quick"], limit: 500 },
    code_graph_path: { from: START, to: "finish" },
    code_graph_area_list: {},
    code_graph_edges: { from: "callers", to: "shared", limit: 100 },
    code_graph_concept_list: {},
    code_graph_diff: { base: "HEAD~1", candidate: "HEAD", strategy: "name-based" },
  };

  test("each tool is asked here, except the one that answers in text", () => {
    expect(Object.keys(OVER).sort()).toEqual(new GraphSession(repos.wide!).listTools().map((tool) => tool.name).filter((name) => name !== "code_graph_stats").sort());
  });

  test.each(Object.entries(OVER))("%s answers valid JSON that says what it left out", async (tool, args) => {
    const { text, json } = await ask(repos.wide!, tool, args);
    expect(text.length).toBeLessThanOrEqual(ANSWER_CAP);
    expect(json.answer_cut).toStartWith("Answer cut to fit 20,000 characters: ");
    // The cut keeps rows: it never empties the answer.
    expect(text.length).toBeGreaterThan(ANSWER_CAP / 2);
  });

  test("a card keeps its sure callers while a possible one is left to drop, and counts both", async () => {
    const { json } = await ask(repos.wide!, "code_graph_symbol", { name: "plain" });
    expect(json.cards).toHaveLength(1);
    expect(json.cards[0].callers.length).toBeGreaterThan(0);
    const all = JSON.parse(await cg(repos.wide!, "symbol", "plain", "--json")).cards[0];
    expect(json.cards[0].callers.length + json.cards[0].more.callers).toBe(all.callers.length + all.more.callers);
  });

  test("a page of impact goes on from the rows it shows, none of the sure ones missed", async () => {
    const seen = new Set<string>();
    let offset: number | undefined = 0;
    let pages = 0;
    let total = 0;
    while (offset !== undefined && pages++ < 50) {
      const { json }: Answer = await ask(repos.wide!, "code_graph_impact", { name: "compat.py", include_possible: true, limit: 500, offset });
      for (const caller of json.callers) seen.add(`${caller.path}#${caller.qualifiedName}`);
      total = json.total;
      expect(json.nextOffset ?? Infinity).toBeGreaterThan(offset);
      offset = json.nextOffset;
    }
    expect(seen.size).toBe(total);
  });
});
