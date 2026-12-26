// `code-graph diff` ended while its sides' language tools run (trustmybot/code-graph#99): by a signal
// to the program or its launcher alone, as a host or `kill` sends it, or, in the MCP server, as the
// client closes its input. A program the diff runs is a stand-in that
// starts a process of its own, writes down both and answers nothing, so whether the machine has room
// for both sides at once or they take turns, it runs when the signal comes.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openSqlite } from "../../lib/graph-file.ts";
import { jdkTest } from "../../lib/jdk.ts";
import { SRC } from "../../lib/paths.ts";
import { privateStateDir } from "../../lib/private-folder.ts";
import { commitFiles, gitRepo } from "../../lib/project.ts";
import { ensureCliBinary } from "../native/cli-binary.ts";

setDefaultTimeout(60_000);

const top = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-interrupt-")));
afterAll(() => rmSync(top, { recursive: true, force: true }));

const isThere = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (what: string, done: () => boolean): Promise<void> => {
  for (const began = Date.now(); !done(); await Bun.sleep(20)) if (Date.now() - began > 20_000) throw new Error(`never: ${what}`);
};

/** Lines of `sh` that answer nothing: they start a process, write down in `started` its number, their own and that of what runs them, and wait. */
const hangs = (started: string): string => `sleep 60 &\necho "$PPID $$ $!" >> '${started}'\nwait\n`;

/** The `code-graph` command package.json's bin names: the launcher of the Rust binary. */
const LAUNCHER = path.join(SRC, "..", "bin", "code-graph.js");

/** Rows of each table a build writes; none without a graph. */
function rowsOf(repo: string): number[] {
  const file = path.join(repo, ".code-graph", "graph.db");
  const tables = ["layers", "files", "symbols"];
  if (!existsSync(file)) return tables.map(() => 0);
  const db = openSqlite(file);
  try {
    return tables.map((table) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  } finally {
    db.close();
  }
}

type StandIns = (hang: string, state: string, started: string) => Record<string, string>;

/**
 * Runs `use` in a repo of two commits of `file`, then expects every process written down to be gone
 * and the graph as it was. `use` starts code-graph with the environment it is given, ends it once
 * `hung` says a stand-in hangs, and waits for its end. `standIns` gives the programs first on the
 * PATH, each its script, from the lines that hang, the state folder and the file they write to.
 */
async function leavesNothing(name: string, file: string, texts: [string, string], standIns: StandIns, use: (repo: string, env: NodeJS.ProcessEnv, hung: () => Promise<void>) => Promise<void>): Promise<void> {
  const folder = path.join(top, name);
  const [repo, bin, started] = ["repo", "bin", "started"].map((part) => path.join(folder, part)) as [string, string, string];
  mkdirSync(bin, { recursive: true });
  const state = privateStateDir();
  for (const [program, script] of Object.entries(standIns(hangs(started), state, started))) {
    writeFileSync(path.join(bin, program), `#!/bin/sh\n${script}`);
    chmodSync(path.join(bin, program), 0o755);
  }
  gitRepo(repo, { [file]: texts[0] });
  commitFiles(repo, { [file]: texts[1] });
  const indexed = Bun.spawnSync([ensureCliBinary(), "index", "--strategy", "name-based"], { cwd: repo, stdout: "ignore", stderr: "inherit" });
  expect(indexed.exitCode).toBe(0);
  const before = rowsOf(repo);

  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODE_GRAPH_STATE_DIR: state };
  await use(repo, env, () => until("a tool starts", () => existsSync(started) && readFileSync(started, "utf8").endsWith("\n")));
  const processes = readFileSync(started, "utf8").trim().split(/\s+/).map(Number);
  try {
    await until("every tool is gone", () => !processes.some(isThere));
  } finally {
    // A failed test leaves none of its own stand-ins behind.
    for (const pid of processes.filter(isThere)) process.kill(pid, "SIGKILL");
  }
  expect(rowsOf(repo)).toEqual(before);
}

/** Ends a diff by `signal`: sent to the program alone, or, as a terminal sends it, to its process group. */
const interrupted = (name: string, signal: NodeJS.Signals, file: string, texts: [string, string], standIns: StandIns, command = [ensureCliBinary()], toGroup = false): Promise<void> =>
  leavesNothing(name, file, texts, standIns, async (repo, env, hung) => {
    const run = spawn(command[0]!, [...command.slice(1), "diff", "HEAD~1", "HEAD"], { cwd: repo, env, stdio: "ignore", detached: toGroup });
    const ended = new Promise((resolve) => run.on("exit", (_, by) => resolve(by)));
    await hung();
    process.kill(toGroup ? -run.pid! : run.pid!, signal);
    expect(await ended).toBe(signal);
  });

const which = (program: string): string => spawnSync("sh", ["-c", `command -v ${program}`], { encoding: "utf8" }).stdout.trim();

const onUnix = test.skipIf(process.platform === "win32");

/** A TypeScript compiler in code-graph's own folder, run by a `node` that hangs. */
const compilerHangs: StandIns = (hang, state) => {
  const compiler = path.join(state, "tools", "typescript");
  mkdirSync(path.join(compiler, "lib"), { recursive: true });
  writeFileSync(path.join(compiler, "package.json"), `{"version":"5.9.3"}`);
  for (const file of ["typescript.js", "lib.es5.d.ts"]) writeFileSync(path.join(compiler, "lib", file), "");
  return { node: `read -r request\n${hang}` };
};
const SHOP: [string, string] = ["export const one = () => 1;\n", "export const two = () => 2;\n"];
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

onUnix.each(SIGNALS)("%s stops the tools of both sides with what they started, and leaves no layer", (signal) => interrupted(signal, signal, "shop.ts", SHOP, compilerHangs));

// The launcher runs on Node, which the stand-in's name would hide: it is started by its path.
const launched = (): string[] => [which("node"), LAUNCHER];

onUnix.each(SIGNALS)("%s to the launcher alone ends the binary and its tools, and the launcher ends by it", (signal) =>
  interrupted(`launcher-${signal}`, signal, "shop.ts", SHOP, compilerHangs, launched()));

onUnix("SIGINT to the launcher's process group, as Ctrl+C sends it, ends all of them once", () =>
  interrupted("launcher-group", "SIGINT", "shop.ts", SHOP, compilerHangs, launched(), true));

onUnix("SIGQUIT to the process group ends the tools too, which are in groups of their own", () => interrupted("group-quit", "SIGQUIT", "shop.ts", SHOP, compilerHangs, undefined, true));

onUnix("a server whose client closed its input stops its diff and the tools, answers the lookup that waits and starts no other diff", () =>
  leavesNothing("client-gone", "shop.ts", SHOP, compilerHangs, async (repo, env, hung) => {
    const server = Bun.spawn([ensureCliBinary(), "mcp"], { cwd: repo, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const call = (id: number, name: string, args: object): string => `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`;
    const diff = { base: "HEAD~1", candidate: "HEAD" };
    server.stdin.write(call(1, "code_graph_find", { query: "two" }) + call(2, "code_graph_diff", diff) + call(3, "code_graph_find", { query: "two" }) + call(4, "code_graph_diff", diff));
    server.stdin.flush();
    await hung();
    server.stdin.end();
    const answers = (await new Response(server.stdout).text()).trim().split("\n").map((line) => JSON.parse(line));
    expect(await server.exited).toBe(0);
    expect(answers.map((answer) => [answer.id, answer.result.isError === true])).toEqual([[1, false], [2, true], [3, false], [4, true]]);
    expect(answers[2].result).toEqual(answers[0].result);
    for (const stopped of [answers[1], answers[3]]) expect(stopped.result.content[0].text).toContain("the diff was stopped");
  }));

const PYTHON: [string, string] = ["def one():\n    return 1\n", "def two():\n    return 2\n"];

onUnix("SIGTERM stops a Python on the PATH that does not say where its packages are", () =>
  interrupted("python", "SIGTERM", "shop.py", PYTHON, (hang) => ({ pyrefly: "echo pyrefly 1.5.3\n", python3: hang })));

onUnix("SIGTERM stops what a program left running that has ended", () =>
  interrupted("left", "SIGTERM", "shop.py", PYTHON, (hang, _, started) => ({ pyrefly: `sleep 60 >/dev/null 2>&1 &\nprintf '%s ' $! >> '${started}'\necho pyrefly 1.5.3\n`, python3: hang })));

onUnix("SIGTERM stops a tool that does not say its version", () =>
  interrupted("version", "SIGTERM", "shop.py", PYTHON, (hang) => ({ pyrefly: hang })));

// A helper that failed goes on in the same process: javac reads every file again, Go's type checker
// checks the package again. The copy of the helper a stand-in runs starts the lines that hang there.
const [JAVA, GO] = [which("java"), which("go")];
if (GO === "") console.warn("skipped: the test of diff-interrupt.test.ts that needs go: none on PATH");

/** Writes the lines that hang to a script in `folder`, and beside it a copy of a helper's source with each step after its anchor; gives the copy's path. */
function patched(folder: string, source: string, hang: string, steps: (script: string) => [anchor: string, step: string][]): string {
  const script = path.join(folder, "hangs.sh");
  writeFileSync(script, hang);
  let text = readFileSync(path.join(SRC, "languages", source), "utf8");
  for (const [anchor, step] of steps(script)) {
    expect(text.split(anchor)).toHaveLength(2);
    text = text.replace(anchor, () => `${anchor}\n${step}\n`);
  }
  const copy = path.join(folder, path.basename(source));
  writeFileSync(copy, text);
  return copy;
}

jdkTest(
  "SIGTERM stops javac's adapter as it reads every file again after a failure",
  () => {
    // javac runs out of a small stack at the method's body.
    const deep = (n: number): string => `class Deep { int dig() { return new StringBuilder()${".append(1)".repeat(900)}.length() + ${n}; } }\n`;
    return interrupted("java-again", "SIGTERM", "Deep.java", [deep(1), deep(2)], (hang, state) => {
      const adapter = patched(state, "java/javac_links.java", hang, (script) => [["if (!naming) {", `if (round > 0) new ProcessBuilder("sh", "${script}").start().waitFor();`]]);
      return { java: `if [ "$1" = -version ]; then exec "${JAVA}" -version; fi\nshift\nexec "${JAVA}" -Xss400k "${adapter}" "$@"\n` };
    });
  },
  process.platform !== "win32",
);

test.skipIf(GO === "" || process.platform === "win32")("SIGTERM stops Go's helper as it checks a package again after a failure", () =>
  interrupted("go-again", "SIGTERM", "loom.go", ["package loom\n\nfunc one() int { return 1 }\n", "package loom\n\nfunc two() int { return 2 }\n"], (hang, state) => {
    const helper = patched(state, "go/gotypes.go", hang, (script) => [
      ["attempt func(map[string]string) (*types.Package, error, string)) (*types.Package, error, string) {", `exec.Command("sh", "${script}").Run()`],
      ["failure = guarded(func() {", 'if own { panic("knotted") }'],
    ]);
    return { go: `if [ "$1" = build ]; then cp "${helper}" gotypes.go; fi\nexec "${GO}" "$@"\n` };
  }));
