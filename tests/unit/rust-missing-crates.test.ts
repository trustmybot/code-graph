// A Rust project whose dependencies Cargo has not downloaded says so in its layer's note
// (CODE_GRAPH.md, "Where a language's tool comes from"). rust-analyzer is a stand-in that resolves
// no name, so these tests need no real one; Cargo is the machine's own, in a Cargo home of the
// test's. crates.io is replaced by a registry in a folder, so `cargo fetch` uses no network.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, graphDbPath, openGraphDb } from "../../src/index.ts";
import { statsNative } from "../../src/native/index.ts";
import { cargoIn, manifest, registryIn } from "../lib/cargo.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, gitRepo, RECORD_IGNORE, writeFiles } from "../lib/project.ts";

setDefaultTimeout(60_000);

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const FAR = "git+https://example.test/far#0123456789abcdef0123456789abcdef01234567";
const FAR_LIB = "pub fn far() {}\n";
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

test("a git package alone that is not checked out is named; fetching it removes the note", async () => {
  const far = path.join(scratch, "far");
  const files = {
    ".gitignore": RECORD_IGNORE,
    "Cargo.toml": manifest("grove", `\n[dependencies]\nfar = { git = "file://${far}" }\n`),
    "Cargo.lock": lockOf({ far: `git+file://${far}#${gitRepo(far, { "Cargo.toml": manifest("far"), "src/lib.rs": FAR_LIB })}` }),
    "src/lib.rs": "pub fn reach() { far::far() }\n",
  };
  const commit = gitRepo(project, files);
  const [note] = await notes(commit);
  expect(note).toContain("1 of 1 dependencies Cargo.lock names, for all platforms together, is not downloaded (far-1.0.0);");
  expect(note).toContain("run `cargo fetch` in the repo's top folder, then index again");
  cargoIn(project, "fetch");
  expect(await notes(commit)).toEqual([]);
});

test("fetching what this platform needs removes the note, though a crate of another platform stays missing", async () => {
  registryIn(scratch, cargoHome, { acorn: FAR_LIB, elsewhere: FAR_LIB });
  // `cfg(any())` holds for no platform (The Rust Reference, "Conditional compilation").
  const files = {
    ".gitignore": RECORD_IGNORE,
    "Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\n\n[target.\'cfg(any())\'.dependencies]\nelsewhere = "1"\n'),
    "src/lib.rs": "pub fn reach() { acorn::far() }\n",
  };
  writeFiles(project, files);
  cargoIn(project, "generate-lockfile");
  const commit = gitRepo(project, files);
  expect((await notes(commit))[0]).toContain("2 of 2 dependencies Cargo.lock names, for all platforms together, are not downloaded (acorn-1.0.0, elsewhere-1.0.0);");

  const host = /^host: (.*)$/m.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout)![1]!;
  cargoIn(project, "fetch", "--target", host);
  expect(await notes(commit)).toEqual([]);
});

/** A crate as `cargo vendor` writes it, in the folder `dir` of the project; Cargo reads it by its manifest, whatever `dir` is. */
const vendored = (dir: string, name: string): Record<string, string> => ({
  [`${dir}/Cargo.toml`]: manifest(name),
  [`${dir}/src/lib.rs`]: FAR_LIB,
  [`${dir}/.cargo-checksum.json`]: '{"files":{},"package":null}',
});

test("a crate the settings only plan to vendor is named; vendoring it removes the note with no new commit, whatever its folder's name", async () => {
  const commit = gitRepo(project, {
    ".gitignore": `${RECORD_IGNORE}vendor/\n`,
    ".cargo/config.toml": '[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "vendor"\n',
    "Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\nbirch = "1"\n'),
    "Cargo.lock": lockOf({ acorn: CRATES_IO, birch: CRATES_IO }),
    "src/lib.rs": "pub fn reach() { acorn::far() }\n",
  });
  const [none] = await notes(commit);
  expect(none).toContain("2 of 2 dependencies Cargo.lock names, for all platforms together, are not vendored (acorn-1.0.0, birch-1.0.0);");
  expect(none).toContain("run `cargo vendor` in the repo's top folder, then index again");
  writeFiles(project, vendored("vendor/acorn", "acorn"));
  const [one] = await notes(commit);
  expect(one).toContain("1 of 2 dependencies Cargo.lock names, for all platforms together, is not vendored (birch-1.0.0);");
  expect(one).not.toContain("cargo fetch");
  writeFiles(project, vendored("vendor/b-tree", "birch"));
  expect(await notes(commit)).toEqual([]);
  // A layer built with the vendored crates is stale without them.
  renameSync(path.join(project, "vendor"), path.join(scratch, "vendor"));
  expect(await notes(commit)).toHaveLength(1);
});

test("dependencies vendored outside the repo: the note says that code-graph does not read them there", async () => {
  const outside = path.join(scratch, "outside");
  writeFiles(outside, vendored("acorn", "acorn"));
  const commit = gitRepo(project, {
    ".gitignore": RECORD_IGNORE,
    ".cargo/config.toml": `[source]\ncrates-io = { replace-with = "near" }\nnear = { directory = "${outside}" }\n`,
    "Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\n'),
    "Cargo.lock": lockOf({ acorn: CRATES_IO }),
    "src/lib.rs": "pub fn reach() { acorn::far() }\n",
  });
  expect(await notes(commit)).toEqual([
    `rust: rust-analyzer: Cargo's settings take the dependencies of Cargo.toml from ${outside}, outside the repo, where code-graph does not read them; calls into the workspace's dependencies stay unresolved`,
  ]);
  // Settings that Cargo reads for every folder name it too: Cargo reads it for the copy.
  writeFiles(cargoHome, { "config.toml": `[source.crates-io]\nreplace-with = "near"\n[source.near]\ndirectory = "${outside}"\n` });
  expect(await notes(commit)).toEqual([]);
});

test("a commit with no Cargo.lock: the note names the crate Cargo lacks, and fetching removes it with no new commit", async () => {
  registryIn(scratch, cargoHome, { acorn: FAR_LIB });
  const commit = gitRepo(project, {
    ".gitignore": `${RECORD_IGNORE}Cargo.lock\n`,
    "Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\n'),
    "src/lib.rs": "pub fn reach() { acorn::far() }\n",
  });
  const [note] = await notes(commit);
  expect(note).toContain("Cargo lacks a crate that Cargo.toml needs (");
  expect(note).toContain("acorn");
  expect(note).toContain("), and the commit has no Cargo.lock; calls into the workspace's dependencies stay unresolved: run `cargo fetch` in the repo's top folder, then index again");
  cargoIn(project, "fetch");
  expect(await notes(commit)).toEqual([]);
});

test("an error of Cargo's that is no missing crate: the note gives it, and does not advise `cargo fetch`", async () => {
  const commit = gitRepo(project, {
    ".gitignore": RECORD_IGNORE,
    "tools/grove/Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\nnear = { version = "1", registry = "nowhere" }\n'),
    "tools/grove/Cargo.lock": lockOf({ acorn: CRATES_IO }),
    "tools/grove/src/lib.rs": "pub fn reach() { acorn::far() }\n",
  });
  expect(await notes(commit)).toEqual([
    "rust: rust-analyzer: `cargo metadata` fails in tools/grove (failed to parse manifest at `tools/grove/Cargo.toml`: registry index was not found in any configuration: `nowhere`); calls into the workspace's dependencies stay unresolved",
  ]);
});

test("a project with no dependency has no note", async () => {
  const commit = gitRepo(project, { ".gitignore": RECORD_IGNORE, "Cargo.toml": manifest("grove"), "Cargo.lock": lockOf({}), "src/lib.rs": "pub fn reach() {}\n" });
  expect(await notes(commit)).toEqual([]);
});
