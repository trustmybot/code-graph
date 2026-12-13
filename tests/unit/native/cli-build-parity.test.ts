// The standalone code-graph binary's build commands (docs/RUST_MIGRATION.md, "Step 4: the rest, and
// the switch"): `index` and `tools` run in Rust, with no Bun, and write exactly the stdout and stderr
// the TypeScript command line writes, with the same exit code. Each step runs on twin repos, one
// built by each, so neither reads the other's graph; the repo's path and its commit are the only
// words that differ, and both are set to placeholders before the two are compared.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { ensureCliBinary, TS_MAIN } from "./cli-binary.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

const SHOP: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "src/shop.ts": lines("export function total(prices: number[]): number {", "  return prices.reduce((a, b) => a + b, 0) + tax(prices.length);", "}", "", "export function tax(items: number): number {", "  return items * 2;", "}"),
  "src/cart.ts": lines('import { total } from "./shop.ts";', "", "export function checkout(): number {", "  return total([1, 2]) + helper.spin();", "}"),
  "scripts/run.sh": lines("run() {", "  echo hi", "}"),
  "scripts/tool.rb": lines("def tool", "  1", "end"),
  "README.md": "# shop\n\nA small shop.\n",
};

let binary: string;
let scratch: string;
/** The state folder both runs use: no tool installed, and installs off, so no step downloads. */
let stateDir: string;

beforeAll(() => {
  binary = ensureCliBinary();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cli-build-parity-")));
  stateDir = path.join(scratch, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, "tools.json"), JSON.stringify({ install: false }));
}, 600_000);

afterAll(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

type Run = { stdout: string; stderr: string; code: number };

function run(command: string[], cwd: string): Run {
  const env = { ...process.env, NO_COLOR: "1", CODE_GRAPH_STATE_DIR: stateDir };
  const done = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe", env });
  return { stdout: done.stdout.toString(), stderr: done.stderr.toString(), code: done.exitCode ?? -1 };
}

function gitHead(repo: string): string | null {
  const done = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "HEAD"], { cwd: repo, stdout: "pipe" });
  return done.exitCode === 0 ? done.stdout.toString().trim() : null;
}

/** The text with the repo's path and its commit set to placeholders. */
function neutral(text: string, repo: string): string {
  let out = text.split(repo).join("<repo>");
  const commit = gitHead(repo);
  if (commit !== null) out = out.split(commit).join("<commit>").split(commit.slice(0, 12)).join("<commit>");
  return out;
}

let twins = 0;

/** Two repos holding the same files: one for each command line. */
function twinRepos(files: Record<string, string> | null): [string, string] {
  twins += 1;
  const make = (side: string) => {
    const dir = path.join(scratch, `${twins}-${side}`);
    mkdirSync(dir, { recursive: true });
    if (files === null) Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir });
    else gitRepo(dir, files);
    return dir;
  };
  return [make("ts"), make("rust")];
}

/** One step: its args, its exit code, and what the TypeScript run must show. */
type Step = { args: string[]; code: number; shows: string };

/** Runs each step on both twins in turn, the graph of each kept from step to step. */
function steps(name: string, files: Record<string, string> | null, list: Step[]): void {
  test(name, () => {
    const [tsRepo, rustRepo] = twinRepos(files);
    for (const step of list) {
      const expected = run(["bun", TS_MAIN, ...step.args], tsRepo);
      const actual = run([binary, ...step.args], rustRepo);
      const shown = `code-graph ${step.args.join(" ")}`;
      expect(`${shown}: ${expected.code}`).toBe(`${shown}: ${step.code}`);
      expect(`${expected.stdout}${expected.stderr}`.toLowerCase()).toContain(step.shows.toLowerCase());
      expect(`${shown}\n${neutral(actual.stderr, rustRepo)}`).toBe(`${shown}\n${neutral(expected.stderr, tsRepo)}`);
      expect(`${shown}\n${neutral(actual.stdout, rustRepo)}`).toBe(`${shown}\n${neutral(expected.stdout, tsRepo)}`);
      expect(`${shown}: ${actual.code}`).toBe(`${shown}: ${expected.code}`);
    }
  });
}

describe("the binary's index answers as the TypeScript command line", () => {
  steps("a repo built by name, then by type, and kept when current", SHOP, [
    { args: ["index", "--strategy", "name-based"], code: 0, shows: "Indexed HEAD at" },
    { args: ["index", "--strategy", "name-based"], code: 0, shows: "is current" },
    { args: ["index", "--strategy", "name-based", "--json"], code: 0, shows: '"current": true' },
    { args: ["index", "--strategy", "name-based", "--force", "--json"], code: 0, shows: '"languages"' },
    { args: ["index"], code: 0, shows: "Note: " },
    { args: ["index"], code: 0, shows: "is current" },
    { args: ["index", "--force", "--json"], code: 0, shows: '"strategyNote"' },
    { args: ["index", "--ref", "HEAD", "--force"], code: 0, shows: "Indexed HEAD at" },
  ]);
  steps("the refusals and the help", SHOP, [
    { args: ["index", "--ref", "nope"], code: 1, shows: "names no commit" },
    { args: ["index", "extra"], code: 2, shows: "index takes no arguments" },
    { args: ["index", "--strategy", "fast"], code: 2, shows: "--strategy must be" },
    { args: ["index", "--bogus"], code: 2, shows: "Unknown option" },
    { args: ["index", "--repo", "nowhere"], code: 1, shows: "nowhere" },
    { args: ["index", "--help"], code: 0, shows: "Usage: code-graph index" },
  ]);
  steps("a repo with no commit yet", null, [
    { args: ["index"], code: 0, shows: "no commit yet" },
    { args: ["index", "--json"], code: 0, shows: '"skipped"' },
    { args: ["index", "--ref", "HEAD"], code: 1, shows: "names no commit" },
  ]);
});

describe("the binary's tools answers as the TypeScript command line", () => {
  steps("installs refused, named and from the indexed languages", SHOP, [
    { args: ["tools", "install"], code: 1, shows: "no indexed code" },
    { args: ["tools", "install", "--json"], code: 1, shows: "no indexed code" },
    { args: ["index", "--strategy", "name-based"], code: 0, shows: "Indexed" },
    { args: ["tools", "install"], code: 1, shows: "installs are off" },
    { args: ["tools", "install", "--json"], code: 1, shows: '"failed"' },
    { args: ["tools", "install", "bash", "yaml"], code: 0, shows: "has no language tool" },
    { args: ["tools", "install", "bash", "--json"], code: 0, shows: '"notes"' },
    { args: ["tools", "install", "go"], code: 1, shows: "installs a tool, never a language" },
    { args: ["tools", "install", "cobol"], code: 2, shows: "is not a language" },
    { args: ["tools", "install", "typescript"], code: 1, shows: "installs are off" },
    { args: ["tools", "bogus"], code: 2, shows: "takes no arguments but install" },
    { args: ["tools", "--help"], code: 0, shows: "Usage: code-graph tools" },
  ]);

  // Python's tool is pyright in TypeScript and Pyrefly in Rust (docs/RUST_MIGRATION.md, "Step 5"):
  // its row is left out of the comparison and checked apart.
  const withoutPython = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("python:"))
      .join("\n");

  test("the list of tools, but Python's", () => {
    const [tsRepo, rustRepo] = twinRepos(SHOP);
    const expected = run(["bun", TS_MAIN, "tools"], tsRepo);
    const actual = run([binary, "tools"], rustRepo);
    expect(expected.code).toBe(0);
    expect(expected.stdout).toContain("typescript: ");
    expect(actual.code).toBe(expected.code);
    expect(actual.stderr).toBe(expected.stderr);
    expect(withoutPython(actual.stdout)).toBe(withoutPython(expected.stdout));
    expect(actual.stdout).toContain("python: Pyrefly");
  });

  test("the list of tools as JSON, but Python's", () => {
    const [tsRepo, rustRepo] = twinRepos(SHOP);
    const expected = run(["bun", TS_MAIN, "tools", "--json"], tsRepo);
    const actual = run([binary, "tools", "--json"], rustRepo);
    expect(actual.code).toBe(expected.code);
    type Row = { language: string; tool: string | null };
    const rows = (text: string) => JSON.parse(text) as Row[];
    const others = (list: Row[]) => list.filter((row) => row.language !== "python");
    expect(JSON.stringify(others(rows(actual.stdout)), null, 2)).toBe(JSON.stringify(others(rows(expected.stdout)), null, 2));
    expect(rows(actual.stdout).find((row) => row.language === "python")?.tool).toBe("Pyrefly");
  });
});
