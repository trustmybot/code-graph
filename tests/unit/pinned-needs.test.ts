// The skip of a test over a pinned repo's saved answer (tests/lib/pinned-needs.ts): it names each
// repo that is not on the machine, or lacks something the answer was saved with, and the test runs
// only when nothing is missing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cargoIn, manifest, registryIn } from "../lib/cargo.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { compileDatabaseNeed, cratesNeed, type Need, pinnedReady } from "../lib/pinned-needs.ts";
import type { PinnedRepo } from "../lib/pinned-repo.ts";
import { gitRepo, writeFiles } from "../lib/project.ts";

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-pinned-needs-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** A pinned repo of these files at its own commit, its variable naming its folder. */
function pinned(name: string, files: Record<string, string>): { repo: PinnedRepo; folder: string } {
  const folder = path.join(scratch, name);
  const repo = { name, url: `https://example.test/${name}.git`, commit: gitRepo(folder, files), env: `CODE_GRAPH_PINNED_NEEDS_${name.toUpperCase()}` };
  setEnv(repo.env, folder);
  return { repo, folder };
}

describe("where a saved answer can be compared", () => {
  const lacks: Need = () => "a thing";
  const has: Need = () => null;

  test("a repo with all it needs is ready, and one that lacks something is named with what is missing", () => {
    const [one, two] = [pinned("one", { "a.txt": "1\n" }), pinned("two", { "a.txt": "2\n" })];
    expect(pinnedReady([{ repo: one.repo, needs: [has] }, { repo: two.repo }])).toEqual({ folders: [one.folder, two.folder] });
    expect(pinnedReady([{ repo: one.repo, needs: [lacks, has, lacks] }, { repo: two.repo, needs: [has] }])).toEqual({ skip: [`one at ${one.folder} is missing: a thing; a thing`] });
  });

  test("a repo with no copy is named too, beside one that lacks something", () => {
    const { repo } = pinned("one", { "a.txt": "1\n" });
    const absent = { ...repo, name: "absent", env: "CODE_GRAPH_PINNED_NEEDS_ABSENT" };
    const ready = pinnedReady([{ repo: absent }, { repo, needs: [lacks] }]);
    if (!("skip" in ready)) throw new Error("nothing is missing");
    expect(ready.skip).toHaveLength(2);
    expect(ready.skip[0]).toStartWith("no copy of absent at ");
    expect(ready.skip[1]).toStartWith("one at ");
  });

  test("a checkout at another commit is an error, never a skip", () => {
    const { repo } = pinned("one", { "a.txt": "1\n" });
    expect(pinnedReady([{ repo: { ...repo, commit: "0".repeat(40) }, needs: [lacks] }])).toMatchObject({ error: expect.stringContaining("not the pinned 0000000") });
  });
});

describe("what a language's saved answer needs", () => {
  test("C and C++: the compile database, at either place a build looks", () => {
    for (const place of ["compile_commands.json", "build/compile_commands.json"]) {
      const folder = path.join(scratch, place.replaceAll("/", "-"));
      writeFiles(folder, { "a.c": "int a;\n" });
      expect(compileDatabaseNeed(folder)).toStartWith("no compile_commands.json or build/compile_commands.json");
      writeFiles(folder, { [place]: "[]" });
      expect(compileDatabaseNeed(folder)).toBeNull();
    }
  });

  test("Rust: the crates, by Cargo's word", () => {
    const home = path.join(scratch, "cargo-home");
    setEnv("CARGO_HOME", home);
    registryIn(scratch, home, { knots: "pub fn tie() {}\n" });
    const folder = path.join(scratch, "ship");
    writeFiles(folder, { "Cargo.toml": manifest("ship", '[dependencies]\nknots = "1"\n'), "src/lib.rs": "" });
    cargoIn(folder, "fetch");
    expect(cratesNeed(folder)).toBeNull();
    rmSync(path.join(home, "registry"), { recursive: true });
    expect(cratesNeed(folder)).toMatch(/^crates it depends on \(error: .*knots.*\); run `cargo fetch --locked`/);
  });
});
