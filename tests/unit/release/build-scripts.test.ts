// The build scripts every platform job of a release runs (docs/RELEASE.md): each names the files
// cargo writes on its own platform, Windows among them, so build:native and build:package run there.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtLibrary, cliBinaryPath, findCargo, HANDED_OVER_ENV } from "../../../scripts/build-native.ts";
import { buildRefusal, checkMacosFile, platformFiles } from "../../../scripts/build-package.ts";
import { PLATFORM_TARGETS, platformTarget } from "../../../src/native/platform.ts";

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

test("where the build is handed over ready made, neither the addon nor the binary is built, and the refusal says why", () => {
  const script = path.resolve(import.meta.dir, "..", "..", "..", "scripts", "build-native.ts");
  for (const [args, file] of [[[], /^code-graph\.\S+\.node is missing or older/], [["cli"], /^code-graph(\.exe)? is missing or older/]] as const) {
    // No cargo is in reach, so a build that is not refused fails here instead of running.
    const run = spawnSync(process.execPath, [script, ...args], { env: { PATH: "", HOME: tmpdir(), [HANDED_OVER_ENV]: "1" }, encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(file);
    expect(run.stderr).toContain(`unset ${HANDED_OVER_ENV}`);
  }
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

describe("which platform package a machine builds", () => {
  const target = (name: string) => PLATFORM_TARGETS.find((t) => t.target === name)!;

  test("its own, with or without the flag", () => {
    for (const own of PLATFORM_TARGETS) for (const flag of [false, true]) expect(buildRefusal(own, own, flag)).toBeNull();
  });

  test("a Mac builds the other macOS target only with --cross-macos, which the refusal names", () => {
    for (const [asked, here] of [["darwin-arm64", "darwin-x64"], ["darwin-x64", "darwin-arm64"]] as const) {
      expect(buildRefusal(target(asked), target(here), true)).toBeNull();
      expect(buildRefusal(target(asked), target(here), false)).toBe(`npm/${asked} is assembled on its own machine: this one builds ${here}; --cross-macos builds it here without running it`);
    }
  });

  test("every other foreign target is refused with the flag too", () => {
    for (const asked of PLATFORM_TARGETS) {
      for (const here of PLATFORM_TARGETS) {
        if (asked === here || (asked.os === "darwin" && here.os === "darwin")) continue;
        expect(buildRefusal(asked, here, true)).toBe(`npm/${asked.target} is assembled on its own machine: this one builds ${here.target}`);
      }
      expect(buildRefusal(asked, null, true)).toContain("this one builds no target");
    }
  });

  test("the command refuses a foreign target with the flag, before it builds anything", () => {
    const foreign = target(platformTarget()?.os === "win32" ? "linux-x64-gnu" : "win32-x64-msvc");
    const done = Bun.spawnSync(["bun", path.join(import.meta.dir, "../../../scripts/build-package.ts"), foreign.target, "--cross-macos"], { stdout: "pipe", stderr: "pipe" });
    expect(done.exitCode).toBe(1);
    expect(done.stderr.toString()).toContain(`npm/${foreign.target} is assembled on its own machine`);
    expect(done.stdout.toString()).toBe("");
  });
});

describe("checkMacosFile", () => {
  /** macOS's tools as they answer for a file of `archs`, signed or not; records what ran. */
  const tools = (archs: string, signed: boolean) => {
    const ran: string[][] = [];
    const run = (command: string[]): string => {
      ran.push(command);
      if (command[0] === "codesign" && !signed) throw new Error("code object is not signed at all");
      return command[0] === "lipo" ? `${archs}\n` : "";
    };
    return { ran, run };
  };

  test("accepts a signed file of the one architecture, without running the file", () => {
    const { ran, run } = tools("arm64", true);
    checkMacosFile("/p/code-graph", "arm64", run);
    expect(ran).toEqual([["lipo", "-archs", "/p/code-graph"], ["codesign", "-v", "/p/code-graph"]]);
    checkMacosFile("/p/code-graph", "x64", tools("x86_64", true).run);
  });

  test("refuses another architecture, one beside the right one, and an unsigned file", () => {
    expect(() => checkMacosFile("/p/code-graph", "arm64", tools("x86_64", true).run)).toThrow("/p/code-graph is built for x86_64, not arm64");
    expect(() => checkMacosFile("/p/code-graph", "arm64", tools("x86_64 arm64", true).run)).toThrow("not arm64");
    expect(() => checkMacosFile("/p/code-graph", "arm64", tools("arm64", false).run)).toThrow("not signed at all");
  });
});
