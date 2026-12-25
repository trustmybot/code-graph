// `code-graph diff` ended while its sides' language tools run (trustmybot/code-graph#99): by a signal
// to the program alone, as a host or `kill` sends it. The TypeScript compiler is a stand-in that
// starts a process of its own, writes down both and answers nothing, so whether the machine has room
// for both sides at once or they take turns, a tool runs when the signal comes.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openSqlite } from "../../lib/graph-file.ts";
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

test.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("%s stops the tools of both sides with what they started, and leaves no layer", async (signal) => {
  const folder = path.join(top, signal);
  const [repo, bin, started] = ["repo", "bin", "started"].map((name) => path.join(folder, name)) as [string, string, string];
  mkdirSync(bin, { recursive: true });
  const node = path.join(bin, "node");
  writeFileSync(node, `#!/bin/sh\nread -r request\nsleep 60 &\necho "$$ $!" >> '${started}'\nwait\n`);
  chmodSync(node, 0o755);
  const state = privateStateDir();
  const compiler = path.join(state, "tools", "typescript");
  mkdirSync(path.join(compiler, "lib"), { recursive: true });
  writeFileSync(path.join(compiler, "package.json"), `{"version":"5.9.3"}`);
  for (const file of ["typescript.js", "lib.es5.d.ts"]) writeFileSync(path.join(compiler, "lib", file), "");
  gitRepo(repo, { "shop.ts": "export const one = () => 1;\n" });
  commitFiles(repo, { "shop.ts": "export const two = () => 2;\n" });

  const run = Bun.spawn([ensureCliBinary(), "diff", "HEAD~1", "HEAD"], {
    cwd: repo,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODE_GRAPH_STATE_DIR: state },
    stdout: "ignore",
    stderr: "ignore",
  });
  await until("a tool starts", () => existsSync(started) && readFileSync(started, "utf8").endsWith("\n"));
  run.kill(signal);
  await run.exited;
  expect(run.signalCode).toBe(signal);
  const processes = readFileSync(started, "utf8").trim().split(/\s+/).map(Number);
  await until("every tool is gone", () => !processes.some(isThere));
  const db = openSqlite(path.join(repo, ".code-graph", "graph.db"));
  try {
    for (const table of ["layers", "files", "symbols"]) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});
