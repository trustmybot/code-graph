// The build scripts every platform job of a release runs (docs/RELEASE.md): each names the files
// cargo writes on its own platform, Windows among them, so build:native and build:package run there.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtLibrary, cliBinaryPath, findCargo } from "../../../scripts/build-native.ts";
import { platformFiles } from "../../../scripts/build-package.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

describe("the files cargo writes on each platform", () => {
  test("the addon's shared library: a dylib on macOS, a .so on Linux, a dll on Windows", () => {
    expect(builtLibrary("darwin")).toBe("libcode_graph_core.dylib");
    expect(builtLibrary("linux")).toBe("libcode_graph_core.so");
    expect(builtLibrary("win32")).toBe("code_graph_core.dll");
    expect(() => builtLibrary("freebsd")).toThrow("no native build for platform freebsd");
  });

  test("the binary is code-graph.exe on Windows and code-graph elsewhere", () => {
    expect(path.basename(cliBinaryPath("/w", "win32"))).toBe("code-graph.exe");
    expect(path.basename(cliBinaryPath("/w", "linux"))).toBe("code-graph");
    expect(path.basename(cliBinaryPath("/w", "darwin"))).toBe("code-graph");
  });

  test("each platform package's binary has the name cargo gives it on that platform", () => {
    for (const target of PLATFORM_TARGETS) expect(platformFiles(target).binary).toBe(path.basename(cliBinaryPath("/w", target.os)));
  });
});

describe("findCargo on Windows", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "code-graph-find-cargo-"));
    mkdirSync(path.join(root, "bin"));
    writeFileSync(path.join(root, "bin", "cargo.exe"), "");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("finds cargo.exe, the name rustup installs there", () => {
    expect(findCargo({ PATH: path.join(root, "bin") }, path.join(root, "home"), "win32")).toBe(path.join(root, "bin", "cargo.exe"));
  });

  test("a cargo.exe is not cargo on another platform", () => {
    expect(() => findCargo({ PATH: path.join(root, "bin") }, path.join(root, "home"), "linux")).toThrow("cargo was not found");
  });
});
