// projectMap from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): each map answers
// exactly what projectMap in the deleted src/lookups.ts answered on the same graph.db and layer, frozen
// in tests/fixtures/expected/project-map.json (tests/lib/frozen.ts). Each test also asserts the case
// it claims is in the answer, so no parity passes on an empty map. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, type MapResult } from "../../../src/index.ts";
import { type MapOptions, projectMapNative } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { git } from "../../lib/git.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const frozen = frozenAnswers(import.meta.path);
/** The most nodes a map holds (MAP_MAX_NODES of the deleted src/lookups.ts). */
const MAP_MAX_NODES = 500;
/** More files in one dir than a map has room for. */
const BIG = MAP_MAX_NODES + 100;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "README.md": "# Fixture\n",
  "index.ts": "export function main(): number { return 1; }\nexport const two = 2;\n",
  "sub/a.ts": "export function a(): number { return 1; }\n",
  "sub/notes.md": "# Notes\n",
  "sub/deep/b.ts": "export function b(): number { return 2; }\n",
  "sub/deep/deeper/c.ts": "export function c(): number { return 3; }\n",
  "sub/deep/deeper/deepest/d.ts": "export function d(): number { return 4; }\n",
  // Dirs whose names a LIKE wildcard would match without its escape.
  "a_b/one.ts": "export const one = 1;\n",
  "a_b/inner/two.ts": "export const two = 2;\n",
  "axb/three.ts": "export const three = 3;\n",
  "p%q/four.ts": "export const four = 4;\n",
  "pxyq/five.ts": "export const five = 5;\n",
  // More files in one dir than the map lists, and a dir after it that the bound leaves out.
  ...Object.fromEntries(Array.from({ length: BIG }, (_, i) => [`big/f${String(i).padStart(3, "0")}.ts`, `export const f${i} = ${i};\n`])),
  "big/zz/last.ts": "export const last = 0;\n",
};

let project: string;
let store: Store;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-map-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    const full = path.join(project, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fixture");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  writeSetting(store, HUMAN, "branching_strategy", "feature-branch");
  writeSetting(store, HUMAN, "checks", ["true"]);
  await indexProject(project, store, { rebuild: false });
  dbFile = graphDbPath(project);
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** Asserts projectMapNative answers for `options` what projectMap answered, and returns the map. */
function mapParity(options: MapOptions): MapResult {
  return frozen.expect(`projectMap ${JSON.stringify(options)}`, projectMapNative(dbFile, BASE_LAYER, options));
}

const dirPaths = (map: MapResult) => map.dirs.map((dir) => dir.path);
const listed = (map: MapResult) => map.dirs.filter((dir) => dir.files !== undefined).map((dir) => dir.path);

describe("projectMap from the Rust addon", () => {
  test("the root at depth 1 lists the root alone, with its files", () => {
    const map = mapParity({ depth: 1 });
    expect(map.root).toBe(".");
    expect(dirPaths(map)).toEqual(["."]);
    expect(map.dirs[0]!.files!.map((file) => file.path)).toContain("index.ts");
    expect(map.dirs[0]!.files!.find((file) => file.path === "index.ts")!.symbols).toBe(2);
  });

  test("the root at depth 2: files on the root only, the dirs below it bare", () => {
    const map = mapParity({});
    expect(map.depth).toBe(2);
    expect(dirPaths(map)).toContain("sub");
    expect(listed(map)).toEqual(["."]);
    expect(map.dirs.find((dir) => dir.path === "sub")).not.toHaveProperty("files");
  });

  test("the root at depth 3 lists the files of the first level until the big dir fills the map", () => {
    const map = mapParity({ path: ".", depth: 3 });
    expect(listed(map)).toEqual([".", "a_b", "axb", "big"]);
    expect(dirPaths(map)).toContain("a_b/inner");
    expect(map.dirs.find((dir) => dir.path === "a_b/inner")).not.toHaveProperty("files");
    expect(dirPaths(map)).not.toContain("sub");
    expect(map.truncated).toBe(true);
  });

  test("a subdirectory at depth 3 lists two levels of files and leaves out the fourth level", () => {
    const map = mapParity({ path: "sub", depth: 3 });
    expect(dirPaths(map)).not.toContain("sub/deep/deeper/deepest");
    expect(map.truncated).toBe(false);
  });

  test("a subdirectory given as ./sub/ and as sub", () => {
    const dotted = mapParity({ path: "./sub/", depth: 3 });
    expect(dotted.root).toBe("sub");
    expect(dirPaths(dotted)).toEqual(["sub", "sub/deep", "sub/deep/deeper"]);
    expect(listed(dotted)).toEqual(["sub", "sub/deep"]);
    const bare = mapParity({ path: "sub", depth: 3 });
    expect(bare).toEqual(dotted);
  });

  test("an empty path is the root", () => {
    expect(mapParity({ path: "", depth: 1 }).root).toBe(".");
  });

  test("a missing root answers no dirs", () => {
    const map = mapParity({ path: "nowhere/", depth: 2 });
    expect(map).toEqual({ root: "nowhere", depth: 2, dirs: [], truncated: false });
  });

  test("a path holding _ or % matches itself, not what a wildcard would", () => {
    const underscore = mapParity({ path: "a_b", depth: 3 });
    expect(dirPaths(underscore)).toEqual(["a_b", "a_b/inner"]);
    const percent = mapParity({ path: "p%q", depth: 2 });
    expect(dirPaths(percent)).toEqual(["p%q"]);
  });

  test(`a dir of ${BIG} files is cut at ${MAP_MAX_NODES} nodes, and the dirs after it are left out`, () => {
    const map = mapParity({ path: "big", depth: 2 });
    expect(map.truncated).toBe(true);
    expect(dirPaths(map)).toEqual(["big"]);
    const files = map.dirs[0]!.files!;
    expect(files.length).toBe(MAP_MAX_NODES - 1);
    // A dir's file count holds the files of the dirs below it too.
    expect(map.dirs[0]!.fileCount).toBe(BIG + 1);
  });

  test("a depth-1 map of the big dir lists its files cut part way", () => {
    const map = mapParity({ path: "big", depth: 1 });
    expect(map.truncated).toBe(true);
    expect(map.dirs[0]!.files!.length).toBe(MAP_MAX_NODES - 1);
  });
});
