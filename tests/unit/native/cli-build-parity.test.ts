// The standalone code-graph binary's build commands (docs/RUST_MIGRATION.md, "Step 4: the rest, and
// the switch"): `index` and `tools` run in Rust, with no Bun, and write exactly the stdout and stderr
// the deleted TypeScript command line wrote, with the same exit code. The TypeScript runs were made on
// a twin repo, so neither read the other's graph, and are frozen in
// tests/fixtures/expected/unit/native/cli-build-parity.json (tests/lib/frozen.ts) with the repo's
// path, its commit and the scratch folder set to placeholders, the only words that differ.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { frozenAnswers } from "../../lib/frozen.ts";
import { gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { ensureCliBinary } from "./cli-binary.ts";
import { privateStateDir, stateScrubbed } from "../../lib/private-folder.ts";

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
const frozen = frozenAnswers(import.meta.path);
/** The state folder both runs use: no tool installed, and installs off, so no step downloads. */
let stateDir: string;

beforeAll(() => {
  binary = ensureCliBinary();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cli-build-parity-")));
  stateDir = privateStateDir();
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, "tools.json"), JSON.stringify({ install: false }));
}, 600_000);

afterAll(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

type Run = { stdout: string; stderr: string; code: number };

function run(command: string[], cwd: string, more: Record<string, string> = {}): Run {
  const env = { ...process.env, NO_COLOR: "1", CODE_GRAPH_STATE_DIR: stateDir, ...more };
  const done = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe", env });
  return { stdout: done.stdout.toString(), stderr: done.stderr.toString(), code: done.exitCode ?? -1 };
}

function gitHead(repo: string): string | null {
  const done = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "HEAD"], { cwd: repo, stdout: "pipe" });
  return done.exitCode === 0 ? done.stdout.toString().trim() : null;
}

/** The text with the repo's path, its commit and the scratch folder set to placeholders. */
function neutral(text: string, repo: string): string {
  let out = stateScrubbed(text).split(repo).join("<repo>").split(scratch).join("<scratch>");
  const commit = gitHead(repo);
  if (commit !== null) out = out.split(commit).join("<commit>").split(commit.slice(0, 12)).join("<commit>");
  return out;
}

let twins = 0;

/** A repo holding `files`, or none and no commit; `side` names it apart from its twin. */
function makeRepo(files: Record<string, string> | null, side: string): string {
  const dir = path.join(scratch, `${twins}-${side}`);
  mkdirSync(dir, { recursive: true });
  if (files === null) Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir });
  else gitRepo(dir, files);
  return dir;
}

/** The run with the repo's path, its commit and the scratch folder set to placeholders. */
const neutralRun = (done: Run, repo: string): Run => ({ stdout: neutral(done.stdout, repo), stderr: neutral(done.stderr, repo), code: done.code });

/** One step: its args, its exit code, and what the run must show. */
type Step = { args: string[]; code: number; shows: string };

/** Runs each step in turn on one repo, its graph kept from step to step, against the TypeScript run of the step frozen as `<name> step <n>`. */
function steps(name: string, files: Record<string, string> | null, list: Step[]): void {
  test(name, () => {
    twins += 1;
    const repo = makeRepo(files, "rust");
    list.forEach((step, i) => {
      const shown = `code-graph ${step.args.join(" ")}`;
      const actual = run([binary, ...step.args], repo);
      frozen.expect(`${name} step ${i + 1}: ${shown}`, neutralRun(actual, repo));
      expect(`${shown}: ${actual.code}`).toBe(`${shown}: ${step.code}`);
      expect(`${actual.stdout}${actual.stderr}`.toLowerCase()).toContain(step.shows.toLowerCase());
    });
  });
}

describe("the binary's index answers as the TypeScript command line did", () => {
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

/**
 * The machine's tools as the TypeScript run met them, so the list of tools reads the same on every
 * machine: stand-ins on the PATH, before the machine's own, that report the go, clangd and
 * rust-analyzer the TypeScript run found and fail as its `java` did; and an empty Cargo home, so no
 * rust-analyzer of the machine's is found there. The TypeScript run's own paths are frozen as the
 * stand-ins' (`<scratch>/bin`).
 */
function frozenMachineTools(): Record<string, string> {
  const bin = path.join(scratch, "bin");
  const cargoHome = path.join(scratch, "cargo-home");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cargoHome, { recursive: true });
  const program = (name: string, body: string[]) => {
    writeFileSync(path.join(bin, name), ["#!/bin/sh", ...body, ""].join("\n"));
    chmodSync(path.join(bin, name), 0o755);
  };
  program("go", [
    `if [ "$1" = "version" ]; then echo 'go version go1.27.5 darwin/arm64'; exit 0; fi`,
    `if [ "$1" = "env" ] && [ "$2" = "-json" ]; then echo '{"GOVERSION": "go1.27.5", "GOHOSTOS": "darwin", "GOHOSTARCH": "arm64"}'; exit 0; fi`,
    "exit 1",
  ]);
  program("java", ["echo 'The operation couldn’t be completed. Unable to locate a Java Runtime.' >&2", "echo 'Please visit http://www.java.com for information on installing Java.' >&2", "exit 1"]);
  program("clangd", [`if [ "$1" = "--version" ]; then echo 'Apple clangd version 17.0.0 (clang-1700.0.13.5)'; exit 0; fi`, "exit 1"]);
  program("rust-analyzer", [`if [ "$1" = "--version" ]; then echo 'rust-analyzer 1.100.1 (20ddd0171 2026-11-25)'; exit 0; fi`, "exit 1"]);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, CARGO_HOME: cargoHome };
}

describe("the binary's tools answers as the TypeScript command line did", () => {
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
    twins += 1;
    const repo = makeRepo(SHOP, "rust");
    const actual = run([binary, "tools"], repo, frozenMachineTools());
    const shown = (done: Run) => ({ ...neutralRun(done, repo), stdout: withoutPython(neutral(done.stdout, repo)) });
    frozen.expect("code-graph tools, but Python's row", shown(actual));
    expect(actual.code).toBe(0);
    expect(actual.stdout).toContain("typescript: ");
    expect(actual.stdout).toContain("python: Pyrefly");
  });

  test("the list of tools as JSON, but Python's", () => {
    twins += 1;
    const repo = makeRepo(SHOP, "rust");
    const actual = run([binary, "tools", "--json"], repo, frozenMachineTools());
    type Row = { language: string; tool: string | null };
    const rows = (text: string) => JSON.parse(text) as Row[];
    const others = (done: Run, at: string) => ({ code: done.code, rows: rows(neutral(done.stdout, at)).filter((row) => row.language !== "python") });
    frozen.expect("code-graph tools --json, but Python's row", others(actual, repo));
    expect(rows(actual.stdout).find((row) => row.language === "python")?.tool).toBe("Pyrefly");
  });
});
