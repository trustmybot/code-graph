// The boundary between the halves (docs/RUST_MIGRATION.md, "Step 1: the read side"): the Rust
// addon, loaded by Bun through src/native, answers languageCounts exactly as the TypeScript lookup
// does on a graph today's code built, and reads graph.db without writing to it. The addon is
// built first when it is missing or older than its Rust sources: `bun test` runs before `bun run build:native` at a task's close.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, openGraphDb } from "../../../src/database/db.ts";
import { languageCounts } from "../../../src/knowledge/index.ts";
import { languageCountsNative } from "../../../src/native/index.ts";
import { findCargo, nativeAddonIsStale } from "../../../scripts/build-native.ts";
import { git } from "../../lib/git.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

let project: string;
let store: Store;
let dbFile: string;

// JSON and Markdown tie at two files each; one file Linguist does not know has no language.
const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/a.ts": "export function a(): number { return 1; }\n",
  "src/b.ts": "export function b(): number { return 2; }\n",
  "src/c.ts": "export function c(): number { return 3; }\n",
  "README.md": "# Fixture\n",
  "docs/guide.md": "# Guide\n",
  "package.json": "{}\n",
  "config/settings.json": "{}\n",
  "notes.zzunknown": "nothing\n",
};

beforeAll(async () => {
  if (nativeAddonIsStale()) {
    const build = Bun.spawnSync(["bun", path.join(ROOT, "scripts", "build-native.ts")], { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
    if (build.exitCode !== 0) throw new Error(`bun run build:native failed with exit code ${build.exitCode}`);
  }
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-")));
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

function typeScriptCounts(layer: string) {
  const db = openGraphDb(project);
  try {
    return languageCounts(db, layer);
  } finally {
    db.close();
  }
}

/** The bytes of graph.db and of each file beside it (its journal), by name. */
function graphFiles(): Map<string, string> {
  const folder = path.dirname(dbFile);
  return new Map(
    readdirSync(folder)
      .filter((name) => name.startsWith(path.basename(dbFile)))
      .map((name) => [name, createHash("sha256").update(readFileSync(path.join(folder, name))).digest("hex")]),
  );
}

describe("languageCounts from the Rust addon", () => {
  test("deep-equals the TypeScript lookup on the same graph.db and layer, a tie and a file with no language included", () => {
    const expected = typeScriptCounts(BASE_LAYER);
    // The fixture gives what the test is about: a tie between two languages, and files with none.
    expect(expected.filter((row) => row.files === 2).map((row) => row.language)).toEqual(["JSON", "Markdown"]);
    expect(expected.at(-1)).toEqual({ language: null, files: 1 });
    expect(languageCountsNative(dbFile, BASE_LAYER)).toEqual(expected);
  });

  test("an unknown layer has no counts, as in TypeScript", () => {
    expect(languageCountsNative(dbFile, "no-such-layer")).toEqual([]);
    expect(typeScriptCounts("no-such-layer")).toEqual([]);
  });

  test("reads graph.db without writing to it", () => {
    const before = graphFiles();
    languageCountsNative(dbFile, BASE_LAYER);
    expect(graphFiles()).toEqual(before);
  });

  test("a missing graph file is an error naming it, and is not created", () => {
    const missing = path.join(project, "missing", "graph.db");
    expect(() => languageCountsNative(missing, BASE_LAYER)).toThrow(missing);
    expect(existsSync(missing)).toBe(false);
  });
});

describe("finding cargo", () => {
  let places: string;

  beforeAll(() => {
    places = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cargo-")));
    for (const dir of ["on-path", "cargo-home/bin", "home/.cargo/bin"]) {
      mkdirSync(path.join(places, dir), { recursive: true });
      writeFileSync(path.join(places, dir, "cargo"), "");
    }
    mkdirSync(path.join(places, "empty"), { recursive: true });
  });

  afterAll(() => rmSync(places, { recursive: true, force: true }));

  const at = (dir: string) => path.join(places, dir);

  test("PATH first, then $CARGO_HOME/bin, then ~/.cargo/bin", () => {
    expect(findCargo({ PATH: at("on-path"), CARGO_HOME: at("cargo-home") }, at("home"))).toBe(path.join(at("on-path"), "cargo"));
    expect(findCargo({ PATH: at("empty"), CARGO_HOME: at("cargo-home") }, at("home"))).toBe(path.join(at("cargo-home/bin"), "cargo"));
    expect(findCargo({ PATH: at("empty") }, at("home"))).toBe(path.join(at("home/.cargo/bin"), "cargo"));
  });

  test("a directory named cargo is not cargo: the search goes on to the next place", () => {
    mkdirSync(path.join(at("dir-on-path"), "cargo"), { recursive: true });
    expect(findCargo({ PATH: at("dir-on-path"), CARGO_HOME: at("cargo-home") }, at("home"))).toBe(path.join(at("cargo-home/bin"), "cargo"));
    expect(() => findCargo({ PATH: at("dir-on-path") }, at("empty"))).toThrow("cargo was not found");
  });

  test("none has it: the error names the three places", () => {
    expect(() => findCargo({ PATH: at("empty"), CARGO_HOME: at("empty") }, at("empty"))).toThrow(
      "cargo was not found on PATH, in $CARGO_HOME/bin or in ~/.cargo/bin",
    );
  });
});

describe("whether the addon must be built", () => {
  let workspace: string;
  let addon: string;
  const OLD = new Date("2026-01-01T00:00:00Z");
  const NEW = new Date("2026-06-01T00:00:00Z");

  beforeAll(() => {
    workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-stale-")));
    addon = path.join(workspace, "code-graph.node");
  });

  afterAll(() => rmSync(workspace, { recursive: true, force: true }));

  /** A workspace whose sources are all OLD, with an addon built at `builtAt`, or none. */
  function setUp(builtAt: Date | null): void {
    rmSync(workspace, { recursive: true, force: true });
    for (const file of ["core/src/lib.rs", "core/src/nested/graph.rs", "Cargo.toml", "Cargo.lock"]) {
      const full = path.join(workspace, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, "");
      utimesSync(full, OLD, OLD);
    }
    if (builtAt) {
      writeFileSync(addon, "");
      utimesSync(addon, builtAt, builtAt);
    }
  }

  test("a missing addon is built", () => {
    setUp(null);
    expect(nativeAddonIsStale(addon, workspace)).toBe(true);
  });

  test("an addon newer than every source is not rebuilt", () => {
    setUp(NEW);
    expect(nativeAddonIsStale(addon, workspace)).toBe(false);
  });

  for (const file of ["core/src/lib.rs", "core/src/nested/graph.rs", "Cargo.toml", "Cargo.lock"]) {
    test(`an addon older than ${file} is rebuilt`, () => {
      setUp(new Date("2026-03-01T00:00:00Z"));
      utimesSync(path.join(workspace, file), NEW, NEW);
      expect(nativeAddonIsStale(addon, workspace)).toBe(true);
    });
  }

  test("a file outside the sources, such as the target folder, does not make it stale", () => {
    setUp(new Date("2026-03-01T00:00:00Z"));
    const target = path.join(workspace, "target", "release", "lib.so");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "");
    utimesSync(target, NEW, NEW);
    expect(nativeAddonIsStale(addon, workspace)).toBe(false);
  });
});
