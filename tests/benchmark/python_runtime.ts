// The Python benchmark's runtime ground truth: the calls seen while each pinned Python repo's own
// tests run (CODE_GRAPH.md, Benchmark detail: "Recall gets a second ground truth: the calls seen
// when the repo's own tests run"). Every call seen at runtime is real, so recall against it is
// trusted; python_runtime.py records them under Python's own sys.monitoring.
//
//   bun tests/benchmark/python_runtime.ts <repo> [--python <path>] [--minutes <n>]
//
// Copies the repo at its pin into a scratch folder, makes an isolated virtual environment with uv,
// installs the repo there with its own test dependencies, the way its CI or docs say, and runs its
// tests with the collector, within a time limit. The repo is installed editable, so the code that
// runs is the repo's own files and its calls are seen in them. The answer is written to
// ~/.cache/code-graph/runtime/<repo>-<commit7>.json, or to the folder CODE_GRAPH_RUNTIME_DIR names. This step
// uses the network, PyPI and github.com; the benchmark itself never does, as with pinned-repo.ts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { BENCH_REPOS, locate } from "./repos.ts";

/** The end of a runtime edge: a code object's repo-relative file, its co_firstlineno and its co_qualname. */
export type RuntimeEnd = [file: string, line: number, qualname: string];
/** One call seen at runtime, as python_runtime.py writes it; `lines`, for a call that spans lines, are its first and last. */
export type RuntimeEdge = { caller: RuntimeEnd; callee: RuntimeEnd; line: number; kind: "explicit" | "implicit"; via: string; count: number; class?: [file: string | null, qualname: string]; lines?: [first: number, last: number] };
export type RuntimeTests = { passed: number; failed: number; errored: number; skipped: number };
/** python_runtime.py's answer for one repo at one commit. */
export type RuntimeFile = { version: number; repo?: string; commit?: string; python: string; command: string[]; tests: RuntimeTests; faults: number; errors: string[]; edges: RuntimeEdge[] };

export const COLLECTOR = path.join(import.meta.dir, "python_runtime.py");
/** python_runtime.py's VERSION: a runtime answer an older collector wrote is collected again. */
export const RUNTIME_VERSION = 2;

/** Where the runtime answers are kept: the folder CODE_GRAPH_RUNTIME_DIR names, else code-graph's cache folder. */
export function runtimeDir(): string {
  const fromEnv = process.env.CODE_GRAPH_RUNTIME_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(homedir(), ".cache", "code-graph", "runtime");
}

/** The runtime answer's file for a repo at a commit. */
export function runtimePath(repo: string, commit: string): string {
  return path.join(runtimeDir(), `${repo}-${commit.slice(0, 7)}.json`);
}

/** The command that collects a repo's runtime answer. */
export const runtimeCommand = (repo: string): string => `bun tests/benchmark/python_runtime.ts ${repo}`;

/** The runtime answer for a repo at a commit, or why there is none, with the command that makes it. */
export function readRuntime(repo: string, commit: string): RuntimeFile | { error: string } {
  const file = runtimePath(repo, commit);
  if (!existsSync(file)) return { error: `no runtime calls for ${repo} at ${commit.slice(0, 7)} in ${file}; run \`${runtimeCommand(repo)}\` to collect them, or set CODE_GRAPH_RUNTIME_DIR to the folder that holds them` };
  const answer = JSON.parse(readFileSync(file, "utf8")) as RuntimeFile;
  if (answer.version !== RUNTIME_VERSION) return { error: `the runtime calls for ${repo} in ${file} are from collector version ${answer.version}, not ${RUNTIME_VERSION}; run \`${runtimeCommand(repo)}\` to collect them again` };
  return answer;
}

/** What the runtime score of `repo` needs beside its checkout (tests/lib/pinned-needs.ts): its runtime calls. */
export const runtimeKeysNeed = (repo: { name: string; commit: string }) => (): string | null => {
  const read = readRuntime(repo.name, repo.commit);
  return "error" in read ? read.error : null;
};

/**
 * How each pinned Python repo installs its test dependencies and runs its tests, from its own CI
 * or docs (`source`). Each install is `uv pip install` arguments, run in the repo's copy; each test
 * command is what the collector runs, `-m pytest` and its arguments.
 */
export const RUNS: Readonly<Record<string, { install: string[]; test: string[]; env?: Record<string, string>; source: string }>> = {
  flask: { install: ["-e", ".", "--group", "tests"], test: ["-m", "pytest", "-v", "--tb=short"], source: "pyproject.toml, tool.tox.env_run_base: the dependency group `tests`, then pytest" },
  datasette: { install: ["-e", ".", "--group", "dev"], test: ["-m", "pytest"], source: ".github/workflows/test.yml: `pip install . --group dev`, then pytest, every marker in one process" },
  requests: { install: ["-r", "requirements-dev.txt"], test: ["-m", "pytest", "tests"], source: "Makefile: `init` and `test`" },
  rich: {
    install: ["-e", ".", "pytest>=7,<8", "attrs>=21.4,<22", "typing-extensions>=4,<5"],
    test: ["-m", "pytest", "tests", "-vv"],
    env: { TERM: "unknown" },
    source: "pyproject.toml, tool.poetry.dev-dependencies: those the tests import; Makefile: `test-no-cov`",
  },
  httpx: { install: ["-r", "requirements.txt"], test: ["-m", "pytest"], source: "scripts/install and scripts/test" },
};

/** Runs a command and returns its output; with `shown`, its output goes to this process's own, as the tests' does. */
function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer; timeout?: number; shown?: boolean } = {}): Buffer {
  const r = spawnSync(command, args, { ...options, maxBuffer: 1024 * 1024 * 1024, stdio: [options.input === undefined ? "ignore" : "pipe", options.shown === true ? "inherit" : "pipe", "inherit"] });
  if (r.error !== undefined) throw new Error(`${command} ${args.join(" ")}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${r.status ?? r.signal}${r.signal === "SIGTERM" && options.timeout !== undefined ? `, past its time limit of ${options.timeout / 60_000} minutes` : ""}`);
  return r.stdout ?? Buffer.alloc(0);
}

/** Collects one repo's runtime answer and writes it; returns the file written. */
export function collect(repo: string, python: string, minutes: number): string {
  const how = RUNS[repo];
  const bench = BENCH_REPOS.find((r) => r.repo === repo && r.language === "python");
  if (how === undefined || bench === undefined) throw new Error(`no Python repo of the benchmark is named '${repo}'; one of ${Object.keys(RUNS).join(", ")}`);
  const where = locate(bench);
  if ("error" in where) throw new Error(where.error);
  const commit = bench.pinned.commit;
  const out = runtimePath(repo, commit);
  mkdirSync(path.dirname(out), { recursive: true });
  const work = mkdtempSync(path.join(tmpdir(), `code-graph-runtime-${repo}-`));
  try {
    // A copy of the pinned tree: the install and the tests write files, never into the pinned copy.
    const src = path.join(work, "src");
    mkdirSync(src);
    run("tar", ["-x", "-C", src], { input: run("git", ["-C", where.folder, "archive", "--format=tar", commit]) });
    const venv = path.join(work, "venv");
    run("uv", ["venv", "--quiet", "--python", python, venv]);
    const venvPython = path.join(venv, "bin", "python");
    run("uv", ["pip", "install", "--python", venvPython, ...how.install], { cwd: src });
    console.error(`running ${repo}'s tests at ${commit.slice(0, 7)} under the collector, within ${minutes} minutes…`);
    run(venvPython, [COLLECTOR, src, out, ...how.test], { cwd: src, env: { ...process.env, ...how.env, VIRTUAL_ENV: venv }, timeout: minutes * 60_000, shown: true });
    const answer = JSON.parse(readFileSync(out, "utf8")) as RuntimeFile;
    writeFileSync(out, JSON.stringify({ ...answer, repo, commit, install: how.install, source: how.source }));
    const explicit = answer.edges.filter((e) => e.kind === "explicit").length;
    console.log(`${repo}: tests ${JSON.stringify(answer.tests)}; ${answer.edges.length} edges, ${explicit} explicit, ${answer.edges.length - explicit} implicit; ${answer.faults} collector faults; written to ${out}`);
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function argValue(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const repo = args[0];
  if (repo === undefined || repo.startsWith("--")) {
    console.error(`usage: bun tests/benchmark/python_runtime.ts <repo> [--python <path>] [--minutes <n>]; repo is one of ${Object.keys(RUNS).join(", ")}`);
    process.exit(2);
  }
  // Python 3.12 by default: the repos' pinned dependencies may not support a newer one yet.
  const python = argValue(args, "--python") ?? "python3.12";
  const minutes = Number(argValue(args, "--minutes") ?? "60");
  try {
    collect(repo, python, minutes);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
