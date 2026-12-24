// Whether the addon must be rebuilt (scripts/build-native.ts): besides the workspace's own crates, it is
// stale when a file compiled into it from outside the workspace changes, a crate named as a path
// dependency (src/languages/sql/parser) or a file read with include_str! or include_bytes!
// (src/linguist/data, the lists under src/languages). The inputs are found from the crates, not listed.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { addonSources, nativeAddonIsStale, RUST_WORKSPACE } from "../../../scripts/build-native.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const OLD = new Date("2026-01-01T00:00:00Z");
const BUILT = new Date("2026-03-01T00:00:00Z");
const NEW = new Date("2026-06-01T00:00:00Z");

describe("the addon's inputs outside the workspace", () => {
  let root: string;
  let workspace: string;
  let addon: string;

  // A project like this one: rust/ is the workspace; a crate of it includes files of src/ and depends on a crate under src/.
  const FILES: Record<string, string> = {
    "rust/Cargo.toml": '[workspace]\nmembers = ["linguist", "extract"]\n',
    "rust/Cargo.lock": "",
    "rust/linguist/Cargo.toml": '[package]\nname = "linguist"\n\n[lib]\npath = "src/lib.rs"\n',
    "rust/linguist/src/lib.rs": 'const LANGUAGES: &str = include_str!("../../../src/linguist/data/languages.yml");\n',
    "rust/extract/Cargo.toml": '[package]\nname = "extract"\n\n[dependencies]\nsql-tables = { path = "../../src/languages/sql/parser" }\nlinguist = { path = "../linguist" }\n',
    "rust/extract/src/lib.rs": "mod go;\n",
    "rust/extract/src/go/builtins.rs": 'const SOURCE: &str = include_str!("../../../../src/languages/go/builtins.ts");\nconst ICON: &[u8] = include_bytes!( "../../../../src/languages/go/icon.bin" );\n',
    "src/linguist/data/languages.yml": "",
    "src/linguist/data/LICENSE": "",
    "src/languages/go/builtins.ts": "",
    "src/languages/go/icon.bin": "",
    "src/languages/go/other.ts": "",
    "src/languages/sql/parser/Cargo.toml": '[package]\nname = "sql-tables"\n\n[lib]\npath = "src/lib.rs"\n',
    "src/languages/sql/parser/src/lib.rs": "",
  };

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-addon-inputs-")));
    workspace = path.join(root, "rust");
    addon = path.join(root, "code-graph.node");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** Writes the project with every file OLD and an addon built at BUILT. */
  function setUp(): void {
    rmSync(root, { recursive: true, force: true });
    for (const [file, text] of Object.entries(FILES)) {
      const full = path.join(root, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text);
      utimesSync(full, OLD, OLD);
    }
    writeFileSync(addon, "");
    utimesSync(addon, BUILT, BUILT);
  }

  test("an addon newer than every input is not rebuilt", () => {
    setUp();
    expect(nativeAddonIsStale(addon, workspace)).toBe(false);
  });

  for (const file of [
    "src/linguist/data/languages.yml",
    "src/languages/go/builtins.ts",
    "src/languages/go/icon.bin",
    "src/languages/sql/parser/src/lib.rs",
    "src/languages/sql/parser/Cargo.toml",
  ]) {
    test(`an addon older than ${file}, compiled into it from outside the workspace, is rebuilt`, () => {
      setUp();
      utimesSync(path.join(root, file), NEW, NEW);
      expect(nativeAddonIsStale(addon, workspace)).toBe(true);
    });
  }

  for (const file of ["src/linguist/data/LICENSE", "src/languages/go/other.ts"]) {
    test(`a file no crate includes, such as ${file}, does not make it stale`, () => {
      setUp();
      utimesSync(path.join(root, file), NEW, NEW);
      expect(nativeAddonIsStale(addon, workspace)).toBe(false);
    });
  }

  test("an include a crate gains is watched without listing it", () => {
    setUp();
    const added = path.join(root, "src/languages/go/keywords.ts");
    writeFileSync(added, "");
    writeFileSync(path.join(workspace, "extract/src/go/keywords.rs"), 'const K: &str = include_str!("../../../../src/languages/go/keywords.ts");\n');
    utimesSync(path.join(workspace, "extract/src/go/keywords.rs"), OLD, OLD);
    utimesSync(added, NEW, NEW);
    expect(nativeAddonIsStale(addon, workspace)).toBe(true);
  });
});

describe("the addon's inputs in this project", () => {
  const sources = new Set(addonSources(RUST_WORKSPACE));
  const project = path.resolve(RUST_WORKSPACE, "..");

  for (const file of [
    "src/languages/sql/parser/Cargo.toml",
    "src/languages/sql/parser/src/lib.rs",
    "src/linguist/data/languages.yml",
    "src/linguist/data/heuristics.yml",
    "src/linguist/data/generic.yml",
    "src/languages/go/builtins.ts",
    "src/languages/java/builtins.ts",
    "src/languages/python/builtins.ts",
    "src/languages/rust/keywords.ts",
    "src/languages/typescript/globals.ts",
    "rust/extract/build.rs",
    "rust/extract/vendor/tree-sitter-scss/src/parser.c",
    "rust/extract/vendor/tree-sitter-scss/src/scanner.c",
  ]) {
    test(`${file} is an input of the addon`, () => {
      expect(sources.has(path.join(project, file))).toBe(true);
    });
  }
});
