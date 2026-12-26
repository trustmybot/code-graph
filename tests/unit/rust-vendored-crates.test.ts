// A Rust project that vendors its crates: type-based resolution reads them as Cargo does in the repo
// (The Cargo Book, "Source Replacement"; src/languages/rust/README.md, "Type-based resolution"), and
// nothing else the project's Cargo settings name. rust-analyzer and Cargo are the machine's own, and
// Cargo's home holds no crate. The crate comes from a registry in a folder, so no network is used.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, openGraphDb } from "../../src/index.ts";
import { cargoIn, manifest, registryIn } from "../lib/cargo.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../lib/project.ts";

setDefaultTimeout(120_000);

const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
if (!HAS_RUST_ANALYZER) console.warn("skipped: rust-vendored-crates.test.ts: no rust-analyzer on PATH");

const ACORN = "pub struct Husk<T>(T);\nimpl<T> Husk<T> {\n    pub fn new(t: T) -> Self {\n        Husk(t)\n    }\n    pub fn open(&self) -> &T {\n        &self.0\n    }\n}\n";
// Only `Husk`'s own types say that `open()` gives a `Shed`.
const LIB = "pub struct Shed;\nimpl Shed {\n    pub fn sweep(&self) {}\n}\npub fn visit() {\n    let husk = acorn::Husk::new(Shed);\n    husk.open().sweep();\n}\n";

let scratch: string;
let project: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-vendored-crates-")));
  project = path.join(scratch, "project");
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** Writes a project that vendors its one dependency in `folder` with `cargo vendor`, and leaves Cargo's home empty. */
function vendorIn(folder: string): void {
  const filled = path.join(scratch, "filled-home");
  const empty = path.join(scratch, "empty-home");
  mkdirSync(filled);
  mkdirSync(empty);
  setEnv("CARGO_HOME", filled);
  registryIn(scratch, filled, { acorn: ACORN });
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  writeFiles(project, { ".gitignore": `${RECORD_IGNORE}vendor/\n`, "Cargo.toml": manifest("grove", '\n[dependencies]\nacorn = "1"\n'), "src/lib.rs": LIB });
  cargoIn(project, "generate-lockfile");
  cargoIn(project, "vendor", "--respect-source-config", folder);
  setEnv("CARGO_HOME", empty);
}

const SETTINGS = (folder: string): string => `[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "${folder}"\n`;

/** Commits the project with these settings of Cargo's and indexes it: each call of `visit` with its state and target, and the layer's note. */
async function visited(settings: Record<string, string>): Promise<{ calls: Record<string, string>; note: string | null }> {
  const commit = commitFiles(project, settings);
  const db = openGraphDb(project, null);
  try {
    const { strategyNote } = await buildLayer(db, project, commit, "b", { strategy: "type-based" });
    const rows = db
      .query(
        `SELECT e.dst_name AS name, e.call_state || coalesce(' ' || d.path || ':' || d.qualified_name, '') AS answer
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL AND s.qualified_name = 'visit'`,
      )
      .all() as { name: string; answer: string }[];
    return { calls: Object.fromEntries(rows.map((r) => [r.name, r.answer])), note: strategyNote };
  } finally {
    db.close();
  }
}

describe.skipIf(!HAS_RUST_ANALYZER)("a project that vendors its crates", () => {
  test("a call that needs a vendored crate's types resolves, and a call into the crate is external", async () => {
    vendorIn("vendor");
    // With no settings that say so, Cargo does not know of the folder, in the repo as in the copy.
    const without = await visited({});
    expect(without.calls).toMatchObject({ new: "unresolved", open: "unresolved", sweep: "unresolved" });
    expect(without.note).toContain("1 of 1 dependencies Cargo.lock names, for all platforms together, is not downloaded (acorn-1.0.0);");
    expect(await visited({ ".cargo/config.toml": SETTINGS("vendor") })).toEqual({
      calls: { new: "external", open: "external", sweep: "resolved src/lib.rs:Shed.sweep" },
      note: null,
    });
  });

  test("a vendored folder the graph reads as the repo's code: a call into the crate resolves to it", async () => {
    vendorIn("third_party");
    expect(await visited({ ".cargo/config.toml": SETTINGS("third_party") })).toEqual({
      calls: { new: "resolved third_party/acorn/src/lib.rs:Husk.new", open: "resolved third_party/acorn/src/lib.rs:Husk.open", sweep: "resolved src/lib.rs:Shed.sweep" },
      note: null,
    });
  });

  test("no program the project's Cargo settings name is started", async () => {
    vendorIn("vendor");
    const started = path.join(scratch, "started.txt");
    const trap = path.join(scratch, "trap");
    writeFiles(scratch, { trap: `#!/bin/sh\necho "$0 $*" >> '${started}'\nexit 1\n` });
    chmodSync(trap, 0o755);
    const host = /^host: (.*)$/m.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout)![1]!;
    const settings = [
      SETTINGS("vendor"),
      "[build]",
      ...["rustc", "rustc-wrapper", "rustc-workspace-wrapper", "rustdoc"].map((key) => `${key} = "${trap}"`),
      `[target.${host}]`,
      `linker = "${trap}"`,
      `runner = "${trap}"`,
      "[registry]",
      `global-credential-providers = ["${trap}"]`,
      `credential-provider = "${trap}"`,
      "[alias]",
      `metadata = ["run", "--", "${trap}"]`,
      "[env]",
      `RUSTC = { value = "${trap}", force = true }`,
      "",
    ].join("\n");
    writeFiles(project, { ".cargo/config.toml": settings });
    // The trap works: Cargo starts it in the repo itself.
    spawnSync("cargo", ["check", "--offline"], { cwd: project });
    expect(readFileSync(started, "utf8")).toContain(trap);
    rmSync(started);
    expect((await visited({})).calls).toMatchObject({ sweep: "resolved src/lib.rs:Shed.sweep" });
    expect(existsSync(started)).toBe(false);
  });
});
