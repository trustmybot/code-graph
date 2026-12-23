// A host's type-based build installs the pinned tool of each language of the commit that the find
// order finds no copy of (CODE_GRAPH.md, "Where a language's tool comes from"); `installTools`
// marks the host's build, and a read's rebuild leaves it out. No test here downloads: the download
// itself, stubbed, is held by rust/tools/src/install.rs and rust/cli/src/build_setup.rs.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { BASE_LAYER, buildLayer, type CopyPlaces, installTool, languageNamed, layerNoteParts, openGraphDb } from "../../../src/index.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { gitRepo } from "../../lib/project.ts";
import { ensureNativeAddon } from "./parity.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

ensureNativeAddon();

let scratch: string;
let repo: string;
let commit: string;
let places: CopyPlaces;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-build-installs-")));
  repo = path.join(scratch, "shop");
  commit = gitRepo(repo, { "src/shop.ts": "export function total(): number {\n  return 1;\n}\n" });
  places = { searchPath: path.join(scratch, "no-programs"), stateDir: privateStateDir() };
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

test("a read's rebuild, with no installTools, installs nothing and names `tools install`", async () => {
  const db = openGraphDb(repo);
  try {
    const stats = await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places });
    expect(existsSync(path.join(places.stateDir, "tools"))).toBe(false);
    expect(layerNoteParts(stats.actionableNote).join("; ")).toContain("`code-graph tools install` installs it");
  } finally {
    db.close();
  }
});

test("a host's build with installs off in tools.json installs nothing and still builds", async () => {
  mkdirSync(places.stateDir, { recursive: true });
  writeFileSync(path.join(places.stateDir, "tools.json"), JSON.stringify({ install: false }));
  const db = openGraphDb(repo);
  try {
    const stats = await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places, installTools: true });
    expect(stats.strategy).toBe("type-based");
    expect(existsSync(path.join(places.stateDir, "tools"))).toBe(false);
    const note = layerNoteParts(stats.actionableNote).join("; ");
    expect(note).toContain("installs are off in");
    expect(note).toContain("`code-graph tools install`");
  } finally {
    db.close();
  }
});

test("installTool installs off the JavaScript thread: the addon answers a Promise, which the package awaits", async () => {
  mkdirSync(places.stateDir, { recursive: true });
  writeFileSync(path.join(places.stateDir, "tools.json"), JSON.stringify({ install: false }));
  const addon = createRequire(import.meta.url)(nativeAddonPath()) as { toolsInstallNamed(tool: string, places: string, platform?: string): unknown };
  const pending = addon.toolsInstallNamed("ty", JSON.stringify(places));
  expect(pending).toBeInstanceOf(Promise);
  const direct = JSON.parse(await (pending as Promise<string>)) as { failed?: string };
  expect(direct.failed).toContain("installs are off in");

  const copy = languageNamed("python")!.tool!.copy;
  const installed = installTool(copy, { places });
  expect(installed).toBeInstanceOf(Promise);
  expect(await installed).toEqual({ failed: expect.stringContaining("installs are off in") });
  expect(existsSync(path.join(places.stateDir, "tools"))).toBe(false);
});

test("installTool refuses a tool no copy names, as a rejection", async () => {
  await expect(installTool({ tool: "nothing" } as unknown as Parameters<typeof installTool>[0], { places })).rejects.toThrow("code-graph-tools has no tool named nothing");
});
