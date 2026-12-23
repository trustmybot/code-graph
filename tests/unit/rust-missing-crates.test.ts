// A Rust project whose dependencies Cargo has not downloaded says so in its layer's note
// (CODE_GRAPH.md, "Where a language's tool comes from"). rust-analyzer is a stand-in that resolves
// no name, so these tests need no real one; Cargo is the machine's own, in a Cargo home of the
// test's. crates.io is replaced by a registry in a folder, so `cargo fetch` uses no network.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, graphDbPath, openGraphDb } from "../../src/index.ts";
import { statsNative } from "../../src/native/index.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, gitRepo, RECORD_IGNORE, writeFiles } from "../lib/project.ts";

setDefaultTimeout(60_000);

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const FAR = "git+https://example.test/far#0123456789abcdef0123456789abcdef01234567";
const STAND_IN = `#!/bin/sh
case "$1" in
  --version) echo 'rust-analyzer 1.95.0 (fake 2026-01-01)' ;;
  scip) while [ $# -gt 0 ]; do [ "$1" = "--output" ] && : > "$2"; shift; done; exit 0 ;;
  diagnostics) echo 'diagnostic scan complete' ;;
esac
`;

let scratch: string;
let project: string;
let cargoHome: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-missing-crates-")));
  project = path.join(scratch, "project");
  cargoHome = path.join(scratch, "cargo-home");
  mkdirSync(cargoHome);
  setEnv("CARGO_HOME", cargoHome);
  writeFiles(scratch, { "bin/rust-analyzer": STAND_IN });
  chmodSync(path.join(scratch, "bin", "rust-analyzer"), 0o755);
  setEnv("PATH", `${path.join(scratch, "bin")}${path.delimiter}${process.env.PATH}`);
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

const manifest = (name: string, more = "") => `[package]\nname = "${name}"\nversion = "1.0.0"\nedition = "2021"\n${more}`;

/** A Cargo.lock of the package `grove` and what it depends on, by name and source. */
function lockOf(dependencies: Record<string, string>): string {
  const packages = Object.entries(dependencies).map(([name, source]) => `[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = "${source}"\n`);
  const names = Object.keys(dependencies).map((name) => ` "${name}",\n`).join("");
  return ["version = 3\n", ...packages, `[[package]]\nname = "grove"\nversion = "1.0.0"\ndependencies = [\n${names}]\n`].join("\n");
}

/** Indexes the commit again when the layer is stale, and returns the notes the index and the stats carry. */
async function notes(commit: string): Promise<string[]> {
  const db = openGraphDb(project, null);
  try {
    const built = await buildLayer(db, project, commit, BASE_LAYER, { strategy: "type-based" });
    const { actionable } = statsNative(graphDbPath(project), BASE_LAYER).notes;
    expect(built.strategyNote).toBe(actionable.length === 0 ? null : actionable.join("; "));
    return actionable;
  } finally {
    db.close();
  }
}

function cargo(...args: string[]): void {
  const run = spawnSync("cargo", args, { cwd: project, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`cargo ${args.join(" ")}: ${run.stderr}`);
}

/** Replaces crates.io, in Cargo's home, by a registry in a folder that holds these crates at 1.0.0. */
function registryOf(crates: string[]): void {
  const index = path.join(scratch, "index");
  const packed = path.join(scratch, "packed");
  const entries: Record<string, string> = { "config.json": JSON.stringify({ dl: `file://${packed}/{crate}.crate` }) };
  mkdirSync(packed);
  for (const name of crates) {
    writeFiles(path.join(scratch, "sources", `${name}-1.0.0`), { "Cargo.toml": manifest(name), "src/lib.rs": "pub fn far() {}\n" });
    const file = path.join(packed, `${name}.crate`);
    // Without it, macOS's tar adds files of its own, which Cargo refuses.
    const env = { ...process.env, COPYFILE_DISABLE: "1" };
    expect(spawnSync("tar", ["-czf", file, "-C", path.join(scratch, "sources"), `${name}-1.0.0`], { env }).status).toBe(0);
    const cksum = createHash("sha256").update(readFileSync(file)).digest("hex");
    // The index's layout: https://doc.rust-lang.org/cargo/reference/registry-index.html
    entries[`${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`] = `${JSON.stringify({ name, vers: "1.0.0", deps: [], cksum, features: {}, yanked: false })}\n`;
  }
  gitRepo(index, entries);
  writeFiles(cargoHome, { "config.toml": `[source.crates-io]\nreplace-with = "folder"\n[source.folder]\nregistry = "file://${index}"\n` });
}

test("registry crates and a git package that are not on disk: the note counts them, names three and gives the step", async () => {
  const commit = gitRepo(project, {
    ".gitignore": RECORD_IGNORE,
    "tools/grove/Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\nbirch = "1"\ncedar = "1"\nheld = "1"\nfar = { git = "https://example.test/far" }\n'),
    "tools/grove/Cargo.lock": lockOf({ acorn: CRATES_IO, birch: CRATES_IO, cedar: CRATES_IO, far: FAR, held: CRATES_IO }),
    "tools/grove/src/lib.rs": "pub fn reach() { acorn::far() }\n",
  });
  writeFiles(cargoHome, { "registry/src/index.crates.io-0000000000000000/held-1.0.0/Cargo.toml": manifest("held") });
  expect(await notes(commit)).toEqual([
    "rust: rust-analyzer: 4 of 5 dependencies tools/grove/Cargo.lock names, for all platforms together, are not downloaded (acorn-1.0.0, birch-1.0.0, cedar-1.0.0 and 1 more); calls into them, and into the workspace's other dependencies, stay unresolved: run `cargo fetch` in tools/grove, then index again",
  ]);
});

test("a git package alone that is not checked out is named; its checkout removes the note", async () => {
  const commit = gitRepo(project, {
    ".gitignore": RECORD_IGNORE,
    "Cargo.toml": manifest("grove", '\n[dependencies]\nfar = { git = "https://example.test/far" }\n'),
    "Cargo.lock": lockOf({ far: FAR }),
    "src/lib.rs": "pub fn reach() { far::far() }\n",
  });
  const [note] = await notes(commit);
  expect(note).toContain("1 of 1 dependencies Cargo.lock names, for all platforms together, is not downloaded (far-1.0.0);");
  expect(note).toContain("run `cargo fetch` in the repo's top folder, then index again");
  writeFiles(cargoHome, { "git/checkouts/far-0000000000000000/0123456/Cargo.toml": manifest("far") });
  expect(await notes(commit)).toEqual([]);
});

test("fetching what this platform needs removes the note, though a crate of another platform stays missing", async () => {
  registryOf(["acorn", "elsewhere"]);
  // `cfg(any())` holds for no platform (The Rust Reference, "Conditional compilation").
  const files = {
    ".gitignore": RECORD_IGNORE,
    "Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\n\n[target.\'cfg(any())\'.dependencies]\nelsewhere = "1"\n'),
    "src/lib.rs": "pub fn reach() { acorn::far() }\n",
  };
  writeFiles(project, files);
  cargo("generate-lockfile");
  const commit = gitRepo(project, files);
  expect((await notes(commit))[0]).toContain("2 of 2 dependencies Cargo.lock names, for all platforms together, are not downloaded (acorn-1.0.0, elsewhere-1.0.0);");

  const host = /^host: (.*)$/m.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout)![1]!;
  cargo("fetch", "--target", host);
  expect(await notes(commit)).toEqual([]);
});

test("a crate vendored in the project is on disk; one its settings only plan to vendor is not", async () => {
  const commit = gitRepo(project, {
    ".gitignore": `${RECORD_IGNORE}vendor/\n`,
    ".cargo/config.toml": '[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "vendor"\n',
    "Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\nbirch = "1"\n'),
    "Cargo.lock": lockOf({ acorn: CRATES_IO, birch: CRATES_IO }),
    "src/lib.rs": "pub fn reach() { acorn::far() }\n",
  });
  writeFiles(project, { "vendor/acorn/Cargo.toml": manifest("acorn") });
  expect((await notes(commit))[0]).toContain("1 of 2 dependencies Cargo.lock names, for all platforms together, is not downloaded (birch-1.0.0);");
  writeFiles(project, { "vendor/birch-1.0.0/Cargo.toml": manifest("birch") });
  const next = commitFiles(project, { "src/lib.rs": "pub fn reach() { birch::far() }\n" });
  expect(await notes(next)).toEqual([]);
});

test("a project with no dependency has no note", async () => {
  const commit = gitRepo(project, { ".gitignore": RECORD_IGNORE, "Cargo.toml": manifest("grove"), "Cargo.lock": lockOf({}), "src/lib.rs": "pub fn reach() {}\n" });
  expect(await notes(commit)).toEqual([]);
});
