// The files compiled into rust/tools with include_str! (the javac adapter and the Go helper) are
// inputs of the native addon (scripts/build-native.ts): a change to one marks the addon out of date,
// so a rebuilt TypeScript adapter is never paired with a Rust one that carries the old program.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { addonSources, nativeAddonIsStale, RUST_WORKSPACE } from "../../scripts/build-native.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const COMPILED_INTO_TOOLS = ["src/languages/java/javac_links.java", "src/languages/go/gotypes.go"];

describe("the files compiled into rust/tools", () => {
  const sources = new Set(addonSources(RUST_WORKSPACE));
  const project = path.resolve(RUST_WORKSPACE, "..");

  for (const file of COMPILED_INTO_TOOLS) {
    test(`${file} is an input of the addon`, () => {
      expect(sources.has(path.join(project, file))).toBe(true);
    });
  }
});

describe("a change to a file compiled into the tools crate", () => {
  const OLD = new Date("2026-01-01T00:00:00Z");
  const BUILT = new Date("2026-03-01T00:00:00Z");
  const NEW = new Date("2026-06-01T00:00:00Z");
  let root: string;
  let workspace: string;
  let addon: string;

  // A project like this one: rust/tools carries the adapters' programs from src/languages.
  const FILES: Record<string, string> = {
    "rust/Cargo.toml": '[workspace]\nmembers = ["tools"]\n',
    "rust/Cargo.lock": "",
    "rust/tools/Cargo.toml": '[package]\nname = "code-graph-tools"\n',
    "rust/tools/src/lib.rs": "pub mod go;\npub mod java;\n",
    "rust/tools/src/java.rs": 'pub const ADAPTER: &str = include_str!("../../../src/languages/java/javac_links.java");\n',
    "rust/tools/src/go.rs": 'pub const GOTYPES: &str = include_str!("../../../src/languages/go/gotypes.go");\n',
    "src/languages/java/javac_links.java": "",
    "src/languages/go/gotypes.go": "",
    "src/languages/go/tool.ts": "",
  };

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-tools-inputs-")));
    workspace = path.join(root, "rust");
    addon = path.join(root, "code-graph.node");
    for (const [file, text] of Object.entries(FILES)) {
      const at = path.join(root, file);
      mkdirSync(path.dirname(at), { recursive: true });
      writeFileSync(at, text);
    }
    writeFileSync(addon, "");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** Every file OLD and the addon built at BUILT, then `changed` NEW. */
  function changeOnly(changed?: string): void {
    for (const file of Object.keys(FILES)) utimesSync(path.join(root, file), OLD, OLD);
    utimesSync(addon, BUILT, BUILT);
    if (changed !== undefined) utimesSync(path.join(root, changed), NEW, NEW);
  }

  test("with nothing changed since the build, the addon is up to date", () => {
    changeOnly();
    expect(nativeAddonIsStale(addon, workspace)).toBe(false);
  });

  for (const file of COMPILED_INTO_TOOLS) {
    test(`a change to ${file} marks the addon out of date`, () => {
      changeOnly(file);
      expect(nativeAddonIsStale(addon, workspace)).toBe(true);
    });
  }

  test("a change to a file beside them that no crate compiles in does not", () => {
    changeOnly("src/languages/go/tool.ts");
    expect(nativeAddonIsStale(addon, workspace)).toBe(false);
  });
});
