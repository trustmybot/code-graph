// A host compiled into one binary (docs/RUST_MIGRATION.md, "A host compiled into one binary") loads
// the addon by the absolute path CODE_GRAPH_ADDON names, before a local build and the platform
// package, and finds the TypeScript process script beside it; every way of finding no addon throws
// AddonMissingError, which a host tells apart by class or code.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADDON_ENV, AddonMissingError } from "../../../src/index.ts";
import { findAddon } from "../../../src/native/index.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";
import { SHIPPED_TYPESCRIPT_SCRIPT, TYPESCRIPT_SCRIPT_ENV, typescriptProcessScript } from "../../../src/native/typescript-process-path.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-addon-path-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A new folder in the scratch folder holding `files`, each empty. */
function folder(name: string, files: string[] = []): string {
  const dir = path.join(scratch, name);
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(path.join(dir, file), "");
  return dir;
}

const TARGET = PLATFORM_TARGETS[0];

/** What findAddon required, in order, and a requirer that answers each with its own name. */
function recorder() {
  const required: string[] = [];
  return {
    required,
    requireFile: (file: string) => {
      required.push(file);
      return { from: file };
    },
    requirePackage: (target: string) => {
      required.push(`package:${target}`);
      return { from: `package:${target}` };
    },
  };
}

/** The error `call` throws; fails the test when it throws none. */
function thrown(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a throw");
}

test("the environment variable's name is CODE_GRAPH_ADDON", () => {
  expect(ADDON_ENV).toBe("CODE_GRAPH_ADDON");
});

test("the addon CODE_GRAPH_ADDON names is loaded before a local build and the platform package", () => {
  const install = folder("install", ["code-graph.darwin-arm64.node"]);
  const here = folder("here-with-build", ["code-graph.darwin-arm64.node"]);
  const addon = path.join(install, "code-graph.darwin-arm64.node");
  const r = recorder();
  const loaded = findAddon({ env: { [ADDON_ENV]: addon }, here, platform: "darwin", arch: "arm64", target: TARGET, ...r });
  expect(loaded).toEqual({ from: addon });
  expect(r.required).toEqual([addon]);
});

test("with CODE_GRAPH_ADDON empty or unset, the local build comes first, then the platform package", () => {
  const here = folder("here-built", ["code-graph.darwin-arm64.node"]);
  const r = recorder();
  expect(findAddon({ env: { [ADDON_ENV]: "" }, here, platform: "darwin", arch: "arm64", target: TARGET, ...r })).toEqual({ from: path.join(here, "code-graph.darwin-arm64.node") });
  const empty = folder("here-empty");
  const p = recorder();
  expect(findAddon({ env: {}, here: empty, platform: "darwin", arch: "arm64", target: TARGET, ...p })).toEqual({ from: `package:${TARGET.target}` });
});

test("CODE_GRAPH_ADDON naming no file throws with that path, by class and code, and never falls back to another addon", () => {
  const here = folder("here-fallback", ["code-graph.darwin-arm64.node"]);
  const missing = path.join(scratch, "nowhere", "code-graph.darwin-arm64.node");
  const r = recorder();
  const error = thrown(() => findAddon({ env: { [ADDON_ENV]: missing }, here, platform: "darwin", arch: "arm64", target: TARGET, ...r }));
  expect(error).toBeInstanceOf(AddonMissingError);
  expect((error as AddonMissingError).code).toBe("CODE_GRAPH_ADDON_MISSING");
  expect(error.message).toContain(missing);
  expect(error.message).toContain(ADDON_ENV);
  expect(r.required).toEqual([]);
});

test("CODE_GRAPH_ADDON naming a file that does not load throws with the path and the reason, and never falls back", () => {
  const install = folder("install-broken", ["code-graph.darwin-arm64.node"]);
  const addon = path.join(install, "code-graph.darwin-arm64.node");
  let packageTried = false;
  const error = thrown(() =>
    findAddon({
      env: { [ADDON_ENV]: addon },
      here: folder("here-broken", ["code-graph.darwin-arm64.node"]),
      platform: "darwin",
      arch: "arm64",
      target: TARGET,
      requireFile: () => {
        throw new Error("not a valid mach-o file");
      },
      requirePackage: () => {
        packageTried = true;
        return {};
      },
    }),
  );
  expect(error).toBeInstanceOf(AddonMissingError);
  expect((error as AddonMissingError).code).toBe("CODE_GRAPH_ADDON_MISSING");
  expect(error.message).toContain(addon);
  expect(error.message).toContain("not a valid mach-o file");
  expect(packageTried).toBe(false);
});

test("an absent platform package throws AddonMissingError, by class and code, advising CODE_GRAPH_ADDON", () => {
  const error = thrown(() =>
    findAddon({
      env: {},
      here: folder("here-none"),
      platform: "darwin",
      arch: "arm64",
      target: TARGET,
      requirePackage: () => {
        throw new Error("Cannot find module '@trustmybot/code-graph-darwin-arm64'");
      },
    }),
  );
  expect(error).toBeInstanceOf(AddonMissingError);
  expect((error as AddonMissingError).code).toBe("CODE_GRAPH_ADDON_MISSING");
  expect(error.message).toContain("Cannot find module");
  expect(error.message).toContain(ADDON_ENV);
});

test("a platform with no build throws AddonMissingError, by class and code, advising CODE_GRAPH_ADDON", () => {
  const error = thrown(() => findAddon({ env: {}, here: folder("here-sunos"), platform: "sunos", arch: "x64", target: null }));
  expect(error).toBeInstanceOf(AddonMissingError);
  expect((error as AddonMissingError).code).toBe("CODE_GRAPH_ADDON_MISSING");
  expect(error.message).toContain("sunos-x64");
  expect(error.message).toContain(ADDON_ENV);
});

test("with CODE_GRAPH_ADDON set and CODE_GRAPH_TYPESCRIPT_SCRIPT unset, the process script is found in the addon's folder, before the platform package's", () => {
  const install = folder("install-script", ["code-graph.darwin-arm64.node", SHIPPED_TYPESCRIPT_SCRIPT]);
  const pkg = folder("package-script", [SHIPPED_TYPESCRIPT_SCRIPT]);
  const here = folder("here-script");
  const execPath = path.join(folder("bin-script"), "host");
  const env = { [ADDON_ENV]: path.join(install, "code-graph.darwin-arm64.node") };
  expect(typescriptProcessScript({ env, packageFolder: pkg, execPath, here })).toBe(path.join(install, SHIPPED_TYPESCRIPT_SCRIPT));
});

test("CODE_GRAPH_TYPESCRIPT_SCRIPT still comes before the addon's folder, and an addon folder with no script falls through to the platform package", () => {
  const install = folder("install-noscript", ["code-graph.darwin-arm64.node"]);
  const pkg = folder("package-noscript", [SHIPPED_TYPESCRIPT_SCRIPT]);
  const here = folder("here-noscript");
  const execPath = path.join(folder("bin-noscript"), "host");
  const addon = path.join(install, "code-graph.darwin-arm64.node");
  expect(typescriptProcessScript({ env: { [ADDON_ENV]: addon, [TYPESCRIPT_SCRIPT_ENV]: "/named/process.js" }, packageFolder: pkg, execPath, here })).toBe("/named/process.js");
  expect(typescriptProcessScript({ env: { [ADDON_ENV]: addon }, packageFolder: pkg, execPath, here })).toBe(path.join(pkg, SHIPPED_TYPESCRIPT_SCRIPT));
});
