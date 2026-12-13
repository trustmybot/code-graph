// The standalone code-graph binary's command line (docs/RUST_MIGRATION.md, "Step 1: the read side"):
// for every read command and its flags, a bad flag, a missing graph and --help, the binary writes
// exactly the stdout and stderr the TypeScript command line writes, with the same exit code, on the
// same graph. Each case also asserts that the TypeScript run shows what the case names, so no parity
// passes on a branch the fixture never reaches.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EXTRACTOR_VERSION } from "../../../src/build.ts";
import * as readCommands from "../../../src/cli/read-commands.ts";
import { INDEX_USAGE } from "../../../src/cli/index-command.ts";
import { MCP_USAGE } from "../../../src/cli/mcp-command.ts";
import { USAGE } from "../../../src/cli/run.ts";
import { TOOLS_USAGE } from "../../../src/cli/tools-command.ts";
import { ensureCliBinary, makeRepos, TS_MAIN } from "./cli-binary.ts";
import type { Repos } from "./cli-binary.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const RUST = path.resolve(import.meta.dir, "..", "..", "..", "rust");

let binary: string;
let repos: Repos;

beforeAll(async () => {
  binary = ensureCliBinary();
  repos = await makeRepos();
}, 600_000);

afterAll(() => repos?.remove());

type Run = { stdout: string; stderr: string; code: number };

function run(command: string[], cwd: string): Run {
  const done = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  return { stdout: done.stdout.toString(), stderr: done.stderr.toString(), code: done.exitCode ?? -1 };
}

/** One command line: its args, the repo it runs in, and what the TypeScript run must show. */
type Case = { args: string[]; repo?: keyof Omit<Repos, "remove">; code: number; shows: string };

const CASES: Case[] = [
  // The program's own help and usage errors.
  { args: [], code: 2, shows: "Usage: code-graph <command>" },
  { args: ["--help"], code: 0, shows: "Planning:" },
  { args: ["-h"], code: 0, shows: "Planning:" },
  { args: ["help"], code: 0, shows: "Planning:" },
  { args: ["bogus"], code: 2, shows: "no command bogus" },
  { args: ["--repo", "."], code: 2, shows: "no command --repo" },
  // map
  { args: ["map"], code: 0, shows: "src/" },
  { args: ["map", "src"], code: 0, shows: "shop.ts" },
  { args: ["map", "--depth", "1"], code: 0, shows: "./  (9 files)" },
  { args: ["map", "--depth", "0"], code: 2, shows: "--depth" },
  { args: ["map", "--depth", "x"], code: 2, shows: "--depth" },
  { args: ["map", "--json"], code: 0, shows: '"freshness"' },
  { args: ["map", "nowhere"], code: 0, shows: "No directory nowhere" },
  { args: ["map", "a", "b"], code: 2, shows: "Usage: code-graph map" },
  { args: ["map", "--help"], code: 0, shows: "Usage: code-graph map" },
  // find
  { args: ["find", "total"], code: 0, shows: "src/shop.ts" },
  { args: ["find", "zzzqqq"], code: 0, shows: "does not read Ruby" },
  { args: ["find", "total", "--json"], code: 0, shows: '"hits"' },
  { args: ["find"], code: 2, shows: "Usage: code-graph find" },
  { args: ["find", "a", "b"], code: 0, shows: "No matches" },
  { args: ["find", "--foo"], code: 2, shows: "Unknown option '--foo'" },
  { args: ["find", "-x"], code: 2, shows: "Unknown option '-x'" },
  { args: ["find", "--json=1", "total"], code: 2, shows: "does not take an argument" },
  { args: ["find", "total", "--repo"], code: 2, shows: "argument missing" },
  { args: ["find", "total", "--ref", "--json"], code: 2, shows: "ambiguous" },
  { args: ["find", "total", "--ref", "nope"], code: 1, shows: "names no commit" },
  { args: ["find", "total", "--ref", "HEAD"], code: 0, shows: "src/shop.ts" },
  { args: ["find", "total"], repo: "bare", code: 1, shows: "no code graph" },
  { args: ["find", "total"], repo: "behind", code: 0, shows: "behind" },
  // scope
  { args: ["scope", "--objective", "change the tax"], code: 0, shows: "shop" },
  { args: ["scope", "--anchor", "tax", "--anchor", "src/cart.ts"], code: 0, shows: "cart" },
  { args: ["scope", "--objective", "change the tax", "--json"], code: 0, shows: '"files"' },
  { args: ["scope"], code: 2, shows: "Usage: code-graph scope" },
  { args: ["scope", "--objective", "zzzqqq"], code: 0, shows: "No files in scope" },
  // stats
  { args: ["stats"], code: 0, shows: "typescript" },
  { args: ["stats", "--json"], code: 0, shows: '"languages"' },
  { args: ["stats", "extra"], code: 2, shows: "Usage: code-graph stats" },
  { args: ["stats"], repo: "behind", code: 0, shows: "behind" },
  { args: ["stats", "--repo", "/nonexistent-code-graph-repo"], code: 1, shows: "nonexistent" },
  // impact
  { args: ["impact", "tax"], code: 0, shows: "total" },
  { args: ["impact", "tax", "--may", "--depth", "1", "--limit", "1", "--offset", "0"], code: 0, shows: "total" },
  { args: ["impact", "tax", "--json"], code: 0, shows: '"callers"' },
  { args: ["impact", "handle"], code: 0, shows: "src/handlers" },
  { args: ["impact", "handle", "--path", "src/handlers/a.ts"], code: 0, shows: "handle" },
  { args: ["impact", "nothing"], code: 0, shows: "nothing" },
  { args: ["impact", "tax", "--limit", "0"], code: 2, shows: "--limit" },
  { args: ["impact"], code: 2, shows: "Usage: code-graph impact" },
  // tests-for
  { args: ["tests-for", "tax", "total"], code: 0, shows: "tests/shop.test.ts" },
  { args: ["tests-for", "tax", "--json"], code: 0, shows: '"tests"' },
  { args: ["tests-for"], code: 2, shows: "Usage: code-graph tests-for" },
  // symbol
  { args: ["symbol", "total"], code: 0, shows: "checkout" },
  { args: ["symbol", "src/shop.ts"], code: 0, shows: "src/shop.ts" },
  { args: ["symbol", "handle", "--path", "src/handlers/b.ts"], code: 0, shows: "src/handlers/b.ts" },
  { args: ["symbol", "spin"], code: 0, shows: "spin" },
  { args: ["symbol", "nothing"], code: 0, shows: "No such symbol" },
  { args: ["symbol", "scripts/tool.rb"], code: 0, shows: "Ruby" },
  { args: ["symbol", "total", "--json"], code: 0, shows: '"cards"' },
  { args: ["symbol"], code: 2, shows: "Usage: code-graph symbol" },
  // edges
  { args: ["edges"], code: 0, shows: "cart" },
  { args: ["edges", "--from", "cart"], code: 0, shows: "billing" },
  { args: ["edges", "--from", "cart", "--to", "billing", "--kind", "call", "--limit", "5", "--offset", "0"], code: 0, shows: "src/cart.ts" },
  { args: ["edges", "--json"], code: 0, shows: '"freshness"' },
  { args: ["edges", "--from", "nope"], code: 1, shows: "nope" },
  { args: ["edges", "--kind", "both"], code: 2, shows: "--kind" },
  { args: ["edges"], repo: "plain", code: 0, shows: "area" },
  // duplicates
  { args: ["duplicates"], code: 0, shows: "handle" },
  { args: ["duplicates", "--by", "signature", "--kind", "function", "--min", "2", "--limit", "3", "--offset", "1"], code: 0, shows: "No groups past 1" },
  { args: ["duplicates", "--area", "billing", "--skip-area", "cart"], code: 0, shows: "duplicate" },
  { args: ["duplicates", "--json"], code: 0, shows: '"groups"' },
  { args: ["duplicates", "--by", "shape"], code: 2, shows: "--by" },
  { args: ["duplicates", "--area", "nope"], code: 1, shows: "nope" },
  // path
  { args: ["path", "checkout", "tax"], code: 0, shows: "total" },
  { args: ["path", "tax", "checkout"], code: 0, shows: "no" },
  { args: ["path", "checkout", "tax", "--max-depth", "1"], code: 0, shows: "1" },
  { args: ["path", "checkout", "tax", "--json"], code: 0, shows: '"paths"' },
  { args: ["path", "checkout"], code: 2, shows: "Usage: code-graph path" },
  { args: ["path", "checkout", "tax", "--max-depth", "99"], code: 2, shows: "--max-depth" },
  // unresolved
  { args: ["unresolved"], code: 0, shows: "spin" },
  { args: ["unresolved", "--by", "name", "--limit", "2"], code: 0, shows: "spin" },
  { args: ["unresolved", "--reason", "indirect", "--name", "spin", "--area", "cart", "--skip-area", "billing", "--offset", "0"], code: 0, shows: "unresolved" },
  { args: ["unresolved", "--json"], code: 0, shows: '"groups"' },
  { args: ["unresolved", "--reason", "bogus"], code: 2, shows: "--reason" },
  { args: ["unresolved", "--area", "nope"], code: 1, shows: "nope" },
  // dead
  { args: ["dead"], code: 0, shows: "unusedHelper" },
  { args: ["dead", "--category", "unused", "--kind", "function", "--limit", "5", "--offset", "3"], code: 0, shows: "unusedHelper" },
  { args: ["dead", "--area", "billing", "--skip-area", "cart"], code: 0, shows: "Totals" },
  { args: ["dead", "--json"], code: 0, shows: '"rows"' },
  { args: ["dead", "--category", "bogus"], code: 2, shows: "--category" },
  { args: ["dead", "--area", "nope"], code: 1, shows: "nope" },
  // mcp's command line, short of serving.
  { args: ["mcp", "--help"], code: 0, shows: "Usage: code-graph mcp" },
  { args: ["mcp", "extra"], code: 2, shows: "mcp takes no arguments" },
  { args: ["mcp", "--json"], code: 2, shows: "takes no --json" },
  { args: ["mcp", "--bogus"], code: 2, shows: "Unknown option" },
  { args: ["mcp", "--repo", "/nonexistent-code-graph-repo"], code: 1, shows: "nonexistent" },
];

describe("the binary's command line answers as the TypeScript command line", () => {
  for (const c of CASES) {
    test(`${c.repo ?? "shop"}: code-graph ${c.args.join(" ")}`, () => {
      const cwd = repos[c.repo ?? "shop"];
      const expected = run(["bun", TS_MAIN, ...c.args], cwd);
      expect(expected.code).toBe(c.code);
      expect(`${expected.stdout}${expected.stderr}`.toLowerCase()).toContain(c.shows.toLowerCase());
      const actual = run([binary, ...c.args], cwd);
      expect(actual.stderr).toBe(expected.stderr);
      expect(actual.stdout).toBe(expected.stdout);
      expect(actual.code).toBe(expected.code);
    });
  }
});

/** The `pub const NAME: &str = r#"…"#;` items of a Rust file. */
function rustStrings(file: string): Map<string, string> {
  const text = readFileSync(file, "utf8");
  return new Map([...text.matchAll(/pub const (\w+): &str = r#"([\s\S]*?)"#;/g)].map((m) => [m[1]!, m[2]!]));
}

describe("the binary's texts are the TypeScript ones", () => {
  test("every usage in rust/cli/src/usage.rs is its TypeScript twin, word for word", () => {
    const expected = new Map<string, string>([["USAGE", USAGE], ["MCP_USAGE", MCP_USAGE], ["INDEX_USAGE", INDEX_USAGE], ["TOOLS_USAGE", TOOLS_USAGE]]);
    for (const [name, value] of Object.entries(readCommands)) if (name.endsWith("_USAGE")) expected.set(name, value as string);
    const actual = rustStrings(path.join(RUST, "cli", "src", "usage.rs"));
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [name, value] of expected) expect(actual.get(name)).toBe(value);
  });

  test("the reader's EXTRACTOR_VERSION is src/build.ts's", () => {
    const text = readFileSync(path.join(RUST, "read", "src", "layer.rs"), "utf8");
    const match = /pub const EXTRACTOR_VERSION: i64 = (\d+);/.exec(text);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(EXTRACTOR_VERSION);
  });
});
