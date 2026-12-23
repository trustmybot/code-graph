// Loaded before every test file (bunfig.toml): the tools the tests install, in this process or in a
// child, go to a state folder of their own, never the person's real code-graph state folder. A test
// that names its own state folder still does.
//
// The folders are removed by a global afterAll, which bun runs once after the last test file. bun
// test does not fire process "exit" handlers, so an exit handler alone left every folder behind.
import { afterAll } from "bun:test";
import { privateStateDir, removePrivateFolders } from "./private-folder.ts";

if (process.env.CODE_GRAPH_STATE_DIR === undefined) process.env.CODE_GRAPH_STATE_DIR = privateStateDir();
afterAll(removePrivateFolders);
