// A program that embeds the code graph passes its own places (src/program.ts: each name is a
// default an embedding program passes in its place): buildLayer and stillBuiltWith find the
// language tools on the PATH and in the state folder given, keep the helpers they build there, and
// name the program given; with no places they read the machine's, as the code-graph command does.
// No language tool is needed: the `go` is a stub on the PATH given, and Pyrefly, Python's tool in the Rust build, is missing.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BuildOptions, buildLayer, type CopyPlaces, machinePlaces, openGraphDb, PROGRAM_NAME, programStateDir, STATE_DIR_ENV, stillBuiltWith, TESTS_AREA } from "../../src/index.ts";
import { toolsFolder } from "../../src/languages/tool-kit.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { privateStateDir } from "../lib/private-folder.ts";

/** The names the Rust tool layer uses (rust/tools/src/go.rs, rust/tools/src/copy.rs, rust/build/src/tool_edges.rs). */
const HELPER = "gotypes";
const GO_TYPE_CHECKER = "Go's type checker (go/types)";
const TOOL_PATHS_FILE = "tools.json";

setDefaultTimeout(30_000);

let scratch: string;
let project: string;
/** The state folder the machine's places name: a build given other places leaves it empty. */
let machineState: string;
let embedderState: string;
let embedderBin: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-embedding-")));
  project = path.join(scratch, "project");
  machineState = privateStateDir();
  embedderState = privateStateDir();
  embedderBin = path.join(scratch, "acme-bin");
  for (const dir of [project, machineState, embedderState, embedderBin]) mkdirSync(dir, { recursive: true });
  setEnv(STATE_DIR_ENV, machineState);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

const acme = (): CopyPlaces => ({ searchPath: embedderBin, stateDir: embedderState, program: "acme" });

/**
 * A stub `go` in the folder given: it reports Go 1.22 and its settings, and its build writes a
 * helper that fails when run, so the build records the helper and falls back to name-based resolution.
 */
function stubGo(folder: string): string {
  const settings = JSON.stringify({ GOVERSION: "go1.22.0", GOHOSTOS: "stubos", GOHOSTARCH: "stubarch", GOMODCACHE: path.join(scratch, "modules") });
  const script = [
    "#!/bin/sh",
    'case "$1" in',
    '  version) echo "go version go1.22.0 stubos/stubarch" ;;',
    `  env) if [ "$2" = "-json" ]; then echo '${settings}'; else echo ""; fi ;;`,
    '  build) out=""; while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done; printf "#!/bin/sh\\nexit 1\\n" > "$out"; chmod +x "$out" ;;',
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n");
  const file = path.join(folder, "go");
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}

const FILES = {
  ".gitignore": RECORD_IGNORE,
  "go.mod": "module example.test/loom\n\ngo 1.22\n",
  "loom/loom.go": "package loom\n\nfunc Weave() int { return knot() }\n\nfunc knot() int { return 1 }\n",
  "orchard.py": "def pick():\n    return 1\n\n\ndef gather():\n    return pick()\n",
  // The TypeScript compiler is a tool code-graph installs, missing from both tools folders: the note names the install command.
  "spool.ts": "export function spin(): number {\n  return 1;\n}\n",
};

/** Builds the base layer type-based with the options given, on a graph that has no tests area yet; the layer's note and record, and the tests area's creator. */
async function build(options: BuildOptions): Promise<{ note: string; built: string; record: Record<string, { whose: string; path: string | null; helper?: { key: string } }>; testsCreatedBy: unknown }> {
  const sha = commitFiles(project, FILES);
  const db: Database = openGraphDb(project, null);
  try {
    // A graph made before the tests area was built in: the build writes it.
    db.run("DELETE FROM areas WHERE name = ?", [TESTS_AREA]);
    const stats = await buildLayer(db, project, sha, "base", { force: true, strategy: "type-based", ...options });
    const row = db.query("SELECT created_by FROM areas WHERE name = ?").get(TESTS_AREA) as { created_by: string };
    return { note: stats.actionableNote ?? "", built: stats.builtWith!, record: JSON.parse(stats.builtWith!), testsCreatedBy: JSON.parse(row.created_by) };
  } finally {
    db.close();
  }
}

/** Every file under a folder, by its path inside it. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

test("a build given places finds its tools and keeps its helper only there, names the program given and records it as the tests area's creator", async () => {
  const go = stubGo(embedderBin);
  const { note, built, record, testsCreatedBy } = await build({ places: acme() });
  expect(record[GO_TYPE_CHECKER]).toMatchObject({ whose: "user", path: go });
  const key = record[GO_TYPE_CHECKER]!.helper?.key;
  expect(key).toBeString();
  // The helper is built in the embedder's tools folder, and nothing is written to the machine's state folder.
  const helpers = filesUnder(embedderState);
  expect(helpers.length).toBe(1);
  expect(helpers[0]!.startsWith(path.join(path.basename(toolsFolder(embedderState)), HELPER, key!))).toBe(true);
  expect(filesUnder(machineState)).toEqual([]);
  // Pyrefly is missing from the embedder's PATH, and the note names the embedder's install command.
  expect(record.Pyrefly).toMatchObject({ whose: "missing", path: null });
  expect(note).toContain("`acme tools install`");
  expect(note).not.toContain(`\`${PROGRAM_NAME} tools install\``);
  expect(testsCreatedBy).toBe("acme");
  // The same places agree with the build; the machine's places, with no such `go` and no helper, do not.
  expect(stillBuiltWith(project, built, acme())).toBe(true);
  expect(stillBuiltWith(project, built)).toBe(false);
});

test("stillBuiltWith with the build's places reads their state folder: a setting there naming another `go` makes the layer stale", async () => {
  stubGo(embedderBin);
  const { built } = await build({ places: acme() });
  expect(stillBuiltWith(project, built, acme())).toBe(true);
  // The same setting in the machine's state folder changes nothing for these places.
  const other = path.join(scratch, "other-bin");
  mkdirSync(other);
  const setting = JSON.stringify({ paths: { go: stubGo(other) } });
  writeFileSync(path.join(machineState, TOOL_PATHS_FILE), setting);
  expect(stillBuiltWith(project, built, acme())).toBe(true);
  writeFileSync(path.join(embedderState, TOOL_PATHS_FILE), setting);
  expect(stillBuiltWith(project, built, acme())).toBe(false);
});

test("a build given no places reads the machine's, names the code-graph command and records it as the tests area's creator", async () => {
  // The machine's PATH holds the stub `go` only, so no installed Go decides the record.
  stubGo(embedderBin);
  setEnv("PATH", `${embedderBin}${path.delimiter}/usr/bin${path.delimiter}/bin`);
  expect(machinePlaces()).toEqual({ searchPath: process.env.PATH!, stateDir: machineState, program: PROGRAM_NAME, home: process.env.HOME! });
  expect(programStateDir()).toBe(machineState);
  const { note, built, record, testsCreatedBy } = await build({});
  const key = record[GO_TYPE_CHECKER]!.helper?.key;
  expect(filesUnder(machineState).some((file) => file.startsWith(path.join(path.basename(toolsFolder(machineState)), HELPER, key!)))).toBe(true);
  expect(filesUnder(embedderState)).toEqual([]);
  expect(note).toContain(`\`${PROGRAM_NAME} tools install\``);
  expect(testsCreatedBy).toBe(PROGRAM_NAME);
  expect(stillBuiltWith(project, built)).toBe(true);
  expect(stillBuiltWith(project, built, machinePlaces())).toBe(true);
});

test("STATE_DIR_ENV moves only the code-graph command's state folder: another program's is its own folder under XDG_STATE_HOME", () => {
  const xdg = path.join(scratch, "xdg");
  const env = { PATH: embedderBin, HOME: scratch, XDG_STATE_HOME: xdg, [STATE_DIR_ENV]: machineState };
  expect(programStateDir("tmb", env, "linux")).toBe(path.join(xdg, "tmb"));
  expect(machinePlaces(env, "tmb")).toEqual({ searchPath: embedderBin, stateDir: path.join(xdg, "tmb"), program: "tmb", home: scratch });
  // With no XDG_STATE_HOME, under ~/.local/state; on Windows, under LOCALAPPDATA.
  expect(programStateDir("tmb", { HOME: scratch, [STATE_DIR_ENV]: machineState }, "linux")).toBe(path.join(scratch, ".local", "state", "tmb"));
  expect(programStateDir("tmb", { HOME: scratch, LOCALAPPDATA: path.join(scratch, "local"), [STATE_DIR_ENV]: machineState }, "win32")).toBe(path.join(scratch, "local", "tmb"));
  // The code-graph command, by default or by name, still reads the variable.
  expect(programStateDir(undefined, env, "linux")).toBe(machineState);
  expect(programStateDir(PROGRAM_NAME, env, "linux")).toBe(machineState);
  expect(machinePlaces(env)).toEqual({ searchPath: embedderBin, stateDir: machineState, program: PROGRAM_NAME, home: scratch });
  // Unset, the code-graph command's folder is its own under XDG_STATE_HOME too.
  expect(programStateDir(undefined, { HOME: scratch, XDG_STATE_HOME: xdg }, "linux")).toBe(path.join(xdg, PROGRAM_NAME));
});

test("with STATE_DIR_ENV set, a build given an embedding program's machine places keeps tool state only in that program's folder", async () => {
  expect(process.env[STATE_DIR_ENV]).toBe(machineState);
  stubGo(embedderBin);
  const xdg = privateStateDir();
  const places = machinePlaces({ PATH: embedderBin, HOME: scratch, XDG_STATE_HOME: xdg, [STATE_DIR_ENV]: machineState }, "acme");
  expect(places.stateDir).toBe(path.join(xdg, "acme"));
  const { built, record } = await build({ places });
  const key = record[GO_TYPE_CHECKER]!.helper?.key;
  expect(key).toBeString();
  const helpers = filesUnder(places.stateDir);
  expect(helpers.length).toBe(1);
  expect(helpers[0]!.startsWith(path.join(path.basename(toolsFolder(places.stateDir)), HELPER, key!))).toBe(true);
  expect(filesUnder(machineState)).toEqual([]);
  expect(stillBuiltWith(project, built, places)).toBe(true);
  // A tool setting in the variable's folder is not read for these places; one in theirs is.
  const other = path.join(scratch, "other-bin");
  mkdirSync(other);
  const setting = JSON.stringify({ paths: { go: stubGo(other) } });
  writeFileSync(path.join(machineState, TOOL_PATHS_FILE), setting);
  expect(stillBuiltWith(project, built, places)).toBe(true);
  writeFileSync(path.join(places.stateDir, TOOL_PATHS_FILE), setting);
  expect(stillBuiltWith(project, built, places)).toBe(false);
});
