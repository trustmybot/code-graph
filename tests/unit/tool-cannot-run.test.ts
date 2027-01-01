// A type-based layer built while a language's tool was found but could not be opened is rebuilt once
// the tool can be, and not before (trustmybot/code-graph#90; CODE_GRAPH.md, "A type-based graph is
// stale when the tool or the installed packages change", edge case 3). The package's stillBuiltWith
// and buildLayer, and the `code-graph` command's index and diff, each decide reuse by that rule.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, type BuildStats, type CopyPlaces, machinePlaces, openGraphDb, stillBuiltWith } from "../../src/index.ts";
import { TYPESCRIPT_SCRIPT_ENV } from "../../src/native/typescript-process-path.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { openSqlite } from "../lib/graph-file.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { REPO_ROOT } from "../lib/paths.ts";
import { MAIN_LAYER } from "../lib/values.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { pyrefly } from "./native/pyrefly-tool.ts";
import { privateStateDir } from "../lib/private-folder.ts";

setDefaultTimeout(120_000);
beforeAll(installPinnedTools);

const COMPILER = "the TypeScript compiler";
const GO = "Go's type checker (go/types)";
const PROCESS_SCRIPT = path.join(REPO_ROOT, "src", "languages", "typescript", "process.ts");

const TILL = {
  ".gitignore": RECORD_IGNORE,
  "till.ts": "export class Till {\n  ring(): number {\n    return 1;\n  }\n}\n\nexport function sell(till: Till): number {\n  return till.ring();\n}\n",
};

type Entry = { whose: string; opened?: boolean; why?: string };

let scratch: string;
let repo: string;
/** The search path of the build's tools: empty until a test puts a program in it. */
let bin: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cannot-run-")));
  repo = path.join(scratch, "repo");
  bin = path.join(scratch, "bin");
  mkdirSync(bin);
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

const places = (): CopyPlaces => ({ ...machinePlaces(), searchPath: bin });

async function build(commit: string, at: CopyPlaces = places()): Promise<BuildStats> {
  const db = openGraphDb(repo, null);
  try {
    return await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places: at });
  } finally {
    db.close();
  }
}

const entryOf = (record: string, tool: string): Entry => (JSON.parse(record) as Record<string, Entry>)[tool]!;

/** How many of each layer's edges a type tool made, by layer. */
function typeBasedEdges(): Record<string, number> {
  const db = openSqlite(path.join(repo, ".code-graph", "graph.db"), { readonly: true });
  try {
    const rows = db.query("SELECT l.layer, (SELECT count(*) FROM edges e WHERE e.layer = l.layer AND e.strategy = 'type-based') AS n FROM layers l").all() as { layer: string; n: number }[];
    return Object.fromEntries(rows.map((row) => [row.layer, row.n]));
  } finally {
    db.close();
  }
}

/** The answers of several checks in a row. */
const checks = (record: string, at: CopyPlaces = places()): boolean[] => [1, 2, 3].map(() => stillBuiltWith(repo, record, at));

describe("the package", () => {
  test("a layer built with no JS runtime on the search path is stale once one is there, and its rebuild is type-based", async () => {
    const commit = gitRepo(repo, TILL);
    const first = (await build(commit)).builtWith!;
    expect(typeBasedEdges()[BASE_LAYER]).toBe(0);
    expect(checks(first)).toEqual([true, true, true]);
    symlinkSync(process.execPath, path.join(bin, "bun"));
    expect(stillBuiltWith(repo, first, places())).toBe(false);
    const second = (await build(commit)).builtWith!;
    expect(typeBasedEdges()[BASE_LAYER]).toBeGreaterThan(0);
    expect(checks(second)).toEqual([true, true, true]);
  });

  test("the record names each tool that could not be opened and why, a missing copy too", async () => {
    const commit = gitRepo(repo, { ...TILL, "pick.py": "def pick():\n    return 1\n" });
    const noPython = { ...places(), stateDir: privateStateDir(), home: scratch };
    mkdirSync(path.join(noPython.stateDir, "tools"), { recursive: true });
    const missing = (await build(commit, noPython)).builtWith!;
    for (const tool of [COMPILER, "Pyrefly"]) {
      expect(entryOf(missing, tool)).toMatchObject({ whose: "missing", opened: false });
      expect(entryOf(missing, tool).why).toContain("missing");
    }
    const found = (await build(commit)).builtWith!;
    expect(entryOf(found, COMPILER)).toMatchObject({ whose: "code-graph", opened: false, why: "no `node` or `bun` on PATH to run the TypeScript compiler" });
    symlinkSync(process.execPath, path.join(bin, "bun"));
    const ran = entryOf((await build(commit)).builtWith!, COMPILER);
    expect(ran.opened).toBe(true);
    expect(ran.why).toBeUndefined();
  });

  test("a tool that opened and failed while answering is not retried", async () => {
    const commit = gitRepo(repo, TILL);
    symlinkSync(process.execPath, path.join(bin, "bun"));
    const failing = path.join(scratch, "failing.js");
    writeFileSync(failing, "process.exit(3);\n");
    setEnv(TYPESCRIPT_SCRIPT_ENV, failing);
    const stats = await build(commit);
    expect(stats.actionableNote).toContain(`${COMPILER} failed`);
    expect(checks(stats.builtWith!)).toEqual([true, true, true]);
    expect(entryOf(stats.builtWith!, COMPILER).opened).toBe(true);
  });

  test("a record with no word of whether its tool was opened is stale once: the rebuilt layer holds it and is current", async () => {
    const commit = gitRepo(repo, TILL);
    symlinkSync(process.execPath, path.join(bin, "bun"));
    const now = JSON.parse((await build(commit)).builtWith!) as Record<string, Entry>;
    for (const entry of Object.values(now)) {
      delete entry.opened;
      delete entry.why;
    }
    const earlier = JSON.stringify(now);
    const db = openGraphDb(repo, null);
    db.run("UPDATE layers SET built_with = ?", [earlier]);
    db.close();
    expect(stillBuiltWith(repo, earlier, places())).toBe(false);
    const rebuilt = (await build(commit)).builtWith!;
    expect(entryOf(rebuilt, COMPILER).opened).toBe(true);
    expect(checks(rebuilt)).toEqual([true, true, true]);
  });
});

describe("a Node too old for the compiler's process", () => {
  const NODE = Bun.which("node") ?? "";
  const VERSION = Bun.spawnSync([NODE, "-p", "process.versions.node + ' at ' + process.execPath"]).stdout.toString().trim();
  const LOWEST = "Node 22.15 or later (on Node 23, 23.5 or later), or Bun";
  const NOTE = `typescript, tsx, javascript: ${COMPILER} cannot run (Node ${VERSION} is too old to run it: it needs ${LOWEST}), so name-based resolution`;

  /** Puts Node on the search path as `node`, each start adding a line to a file; returns how many there were. `old` takes from it the function an old Node lacks. */
  function addNode(old: boolean): () => number {
    const starts = path.join(scratch, "starts");
    const preload = path.join(scratch, "old.cjs");
    writeFileSync(preload, 'delete require("module").registerHooks;\n');
    writeFileSync(path.join(bin, "node"), `#!/bin/sh\necho start >> '${starts}'\nexec '${NODE}' ${old ? `--require '${preload}'` : ""} "$@"\n`);
    chmodSync(path.join(bin, "node"), 0o755);
    return () => (existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n").length : 0);
  }

  test("alone, the build ends by name with a note naming it, and is built by type once a runtime that works is there", async () => {
    const commit = gitRepo(repo, TILL);
    const starts = addNode(true);
    const stats = await build(commit);
    expect(stats.actionableNote).toBe(NOTE);
    expect(typeBasedEdges()[BASE_LAYER]).toBe(0);
    expect(entryOf(stats.builtWith!, COMPILER).opened).toBe(false);
    expect(checks(stats.builtWith!)).toEqual([true, true, true]);
    expect(starts()).toBe(1);
    addNode(false);
    expect(stillBuiltWith(repo, stats.builtWith!, places())).toBe(false);
    const second = (await build(commit)).builtWith!;
    expect(typeBasedEdges()[BASE_LAYER]).toBeGreaterThan(0);
    expect(checks(second)).toEqual([true, true, true]);
  });

  test("with Bun on the search path, the compiler runs on Bun and no note is made", async () => {
    const commit = gitRepo(repo, TILL);
    const starts = addNode(true);
    symlinkSync(process.execPath, path.join(bin, "bun"));
    const stats = await build(commit);
    expect(starts()).toBe(1);
    expect(stats.actionableNote ?? null).toBeNull();
    expect(typeBasedEdges()[BASE_LAYER]).toBeGreaterThan(0);
    expect(checks(stats.builtWith!)).toEqual([true, true, true]);
  });

  test("a Node that works is started once", async () => {
    const commit = gitRepo(repo, TILL);
    const starts = addNode(false);
    await build(commit);
    expect(typeBasedEdges()[BASE_LAYER]).toBeGreaterThan(0);
    expect(starts()).toBe(1);
  });

  test("the lowest version is documented as the note words it", () => {
    for (const doc of ["docs/USAGE.md", "src/languages/typescript/README.md"]) {
      const text = readFileSync(path.join(REPO_ROOT, doc), "utf8").replace(/\s+/g, " ");
      expect(text).toContain("Node 22.15 or later (on Node 23, 23.5 or later)");
    }
  });
});

describe("Go, whose helper is built to open the tool", () => {
  /** A stub `go` whose build of the helper fails, each build adding a line to `builds`. */
  function failingGo(goroot: string): { builds: () => number; at: CopyPlaces } {
    const log = path.join(scratch, "builds");
    const env = JSON.stringify({ GOVERSION: "go1.22.0", GOHOSTOS: "stubos", GOHOSTARCH: "stubarch", GOROOT: goroot, GOCACHE: path.join(scratch, "cache"), GOMODCACHE: path.join(scratch, "modules") });
    const script = ["#!/bin/sh", 'case "$1" in', '  version) echo "go version go1.22.0 stubos/stubarch" ;;', `  env) if [ "$2" = "-json" ]; then echo '${env}'; else echo ""; fi ;;`, `  *) echo build >> '${log}'; echo "no go/types" >&2; exit 1 ;;`, "esac", ""].join("\n");
    writeFileSync(path.join(bin, "go"), script);
    chmodSync(path.join(bin, "go"), 0o755);
    return { builds: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0), at: { searchPath: bin, stateDir: privateStateDir(), program: "code-graph" } };
  }
  const LOOM = { ".gitignore": RECORD_IGNORE, "go.mod": "module example.test/loom\n\ngo 1.22\n", "loom.go": "package loom\n\nfunc Weave() int { return knot() }\n\nfunc knot() int { return 1 }\n" };

  test("a check builds no helper: the layer stays current while the build would fail again, and is stale once the helper is there", async () => {
    const commit = gitRepo(repo, LOOM);
    const { builds, at } = failingGo(path.join(scratch, "goroot"));
    const record = (await build(commit, at)).builtWith!;
    expect(entryOf(record, GO)).toMatchObject({ whose: "user", opened: false });
    expect(entryOf(record, GO).why).toContain("no go/types");
    expect(builds()).toBe(1);
    expect(checks(record, at)).toEqual([true, true, true]);
    expect(builds()).toBe(1);
    // Another repo's build made it, in the folder its key names.
    const key = (entryOf(record, GO) as unknown as { helper: { key: string } }).helper.key;
    writeFileSync(path.join(at.stateDir, "tools", "gotypes", key, "gotypes"), "");
    expect(stillBuiltWith(repo, record, at)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a state folder other users can write to builds no helper, and the layer is stale once it is the user's alone", async () => {
    const commit = gitRepo(repo, LOOM);
    const { builds, at } = failingGo(path.join(scratch, "goroot"));
    chmodSync(at.stateDir, 0o1777);
    const record = (await build(commit, at)).builtWith!;
    expect(entryOf(record, GO)).toMatchObject({ whose: "user", opened: false });
    expect(entryOf(record, GO).why).toContain(`${at.stateDir} can be written to by every user`);
    expect(checks(record, at)).toEqual([true, true, true]);
    expect(builds()).toBe(0);
    chmodSync(at.stateDir, 0o700);
    expect(stillBuiltWith(repo, record, at)).toBe(false);
  });

  test("a change of what the helper's build needs makes the layer stale: a cache it can write, go/types' source", async () => {
    const commit = gitRepo(repo, LOOM);
    const goroot = path.join(scratch, "goroot");
    const cache = path.join(scratch, "cache");
    mkdirSync(cache);
    chmodSync(cache, 0o555);
    const { at } = failingGo(goroot);
    const unwritable = (await build(commit, at)).builtWith!;
    expect(checks(unwritable, at)).toEqual([true, true, true]);
    chmodSync(cache, 0o755);
    expect(stillBuiltWith(repo, unwritable, at)).toBe(false);
    const noSource = (await build(commit, at)).builtWith!;
    expect(checks(noSource, at)).toEqual([true, true, true]);
    mkdirSync(path.join(goroot, "src", "go", "types"), { recursive: true });
    expect(stillBuiltWith(repo, noSource, at)).toBe(false);
  });
});

describe("the code-graph command, run from a folder that ships no process script", () => {
  let command: string;
  beforeEach(() => {
    command = path.join(bin, "code-graph");
    copyFileSync(ensureCliBinary(), command);
    chmodSync(command, 0o755);
  });

  function run(args: string[], script: string | undefined): string {
    const done = Bun.spawnSync([command, ...args], { cwd: repo, env: { ...process.env, [TYPESCRIPT_SCRIPT_ENV]: script ?? "" } });
    expect({ code: done.exitCode, err: done.stderr.toString() }).toEqual({ code: 0, err: "" });
    return done.stdout.toString();
  }

  test("index: current while there is no script, built again by type once there is, then current", () => {
    gitRepo(repo, TILL);
    expect(run(["index"], undefined)).toContain("cannot run (the TypeScript compiler's process script is not set)");
    expect(typeBasedEdges()[MAIN_LAYER]).toBe(0);
    expect(run(["index"], undefined)).toContain("nothing to build");
    expect(run(["index"], PROCESS_SCRIPT)).not.toContain("nothing to build");
    expect(typeBasedEdges()[MAIN_LAYER]).toBeGreaterThan(0);
    expect(run(["index"], PROCESS_SCRIPT)).toContain("nothing to build");
  });

  test("diff: reads the layers it holds while there is no script, and builds them again by type once there is", () => {
    gitRepo(repo, TILL);
    commitFiles(repo, { "more.ts": 'import { sell, Till } from "./till";\n\nexport function day(): number {\n  return sell(new Till());\n}\n' }, "second");
    run(["diff", "HEAD~1", "HEAD"], undefined);
    expect(Object.values(typeBasedEdges())).toEqual([0, 0]);
    const builtRows = (): unknown[] => {
      const db = openSqlite(path.join(repo, ".code-graph", "graph.db"), { readonly: true });
      try {
        return db.query("SELECT layer, max(rowid) AS row FROM edges GROUP BY layer ORDER BY layer").all();
      } finally {
        db.close();
      }
    };
    const held = builtRows();
    run(["diff", "HEAD~1", "HEAD"], undefined);
    expect(builtRows()).toEqual(held);
    run(["diff", "HEAD~1", "HEAD"], PROCESS_SCRIPT);
    expect(Object.values(typeBasedEdges()).every((n) => n > 0)).toBe(true);
  });

  test("diff: reads the checkout's own layer while there is no script, and not once there is one", () => {
    gitRepo(repo, TILL);
    commitFiles(repo, { "more.ts": 'import { sell, Till } from "./till";\n\nexport function day(): number {\n  return sell(new Till());\n}\n' }, "second");
    run(["index"], undefined);
    const candidate = (script: string | undefined): string => JSON.parse(run(["diff", "HEAD~1", "HEAD", "--json"], script)).candidate.layer;
    expect(candidate(undefined)).toBe(MAIN_LAYER);
    expect(candidate(PROCESS_SCRIPT)).toStartWith("diff:");
  });
});

describe("a settings file of the user's own above the state folder that makes a tool fail", () => {
  /** Builds the repo twice with a state folder in a folder of its own, the second time with `file` in that folder, and answers the second build's note and its calls. */
  async function buildBelow(file: string, text: string): Promise<{ note: string | null; calls: unknown[] }> {
    const commit = gitRepo(repo, {
      ".gitignore": RECORD_IGNORE,
      "Cargo.toml": '[package]\nname = "one"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub fn a() {\n    b();\n}\nfn b() {}\n",
      "till.py": "def sell():\n    return ring()\n\n\ndef ring():\n    return 1\n",
    });
    const above = privateStateDir();
    const at = { ...machinePlaces(), stateDir: path.join(above, "state") };
    mkdirSync(at.stateDir);
    writeFileSync(path.join(at.stateDir, "tools.json"), JSON.stringify({ paths: { pyrefly: pyrefly() } }));
    await build(commit, at);
    expect(typeBasedEdges()[BASE_LAYER]).toBe(2);
    writeFileSync(path.join(above, file), text);
    const db = openGraphDb(repo, null);
    try {
      const { actionableNote } = await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places: at, force: true });
      // Nothing is left of the run that failed.
      expect(readdirSync(path.join(at.stateDir, "scratch"))).toEqual([]);
      const calls = db.query("SELECT dst_name, call_state, strategy, reason FROM edges WHERE layer = ? AND call_state IS NOT NULL ORDER BY dst_name").all(BASE_LAYER);
      return { note: actionableNote, calls };
    } finally {
      db.close();
    }
  }
  const B = { dst_name: "b", call_state: "resolved", strategy: "type-based", reason: null };
  const RING = { dst_name: "ring", call_state: "resolved", strategy: "type-based", reason: null };

  test("Pyrefly's: a note, and name-based resolution for Python", async () => {
    const { note, calls } = await buildBelow("pyrefly.toml", "not toml [\n");
    expect(note).toContain("failed (Pyrefly failed: ");
    // The settings file is named first, with its place, and no word of Pyrefly's log before it.
    expect(note).toMatch(/Pyrefly failed: [^ ]*pyrefly\.toml: /);
    expect(calls).toEqual([B, { ...RING, strategy: "name-based" }]);
  });

  test("Cargo's, a workspace that does not name the crate: a note, and the crate's calls are tool errors", async () => {
    const { note, calls } = await buildBelow("Cargo.toml", '[workspace]\nmembers = ["other"]\n');
    expect(note).toContain("`rust-analyzer scip` failed (");
    expect(calls).toEqual([{ ...B, call_state: "unresolved", reason: "tool-error" }, RING]);
  });
});
