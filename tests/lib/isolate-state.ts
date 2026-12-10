// Loaded before every test file (bunfig.toml): the tools the tests install, in this process or in a
// child, go to a state folder of their own, never the person's real code-graph state folder. A test
// that names its own state folder still does.
//
// The folder is removed by a global afterAll, which bun runs once after the last test file. bun
// test does not fire process "exit" handlers, so an exit handler alone left every folder behind.
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.env.CODE_GRAPH_STATE_DIR === undefined) {
  const stateDir = mkdtempSync(path.join(tmpdir(), "code-graph-test-state-"));
  process.env.CODE_GRAPH_STATE_DIR = stateDir;
  afterAll(() => rmSync(stateDir, { recursive: true, force: true }));
}
