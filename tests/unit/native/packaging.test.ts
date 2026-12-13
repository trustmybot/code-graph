// The package ships as @swc/core does (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"):
// one optional dependency per platform, in npm/<target>, holding the native addon, the `code-graph`
// binary and the TypeScript compiler's process script; the addon's loader and the command's launcher
// pick the same package for a machine.
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import { anchorAssets, platformFiles, platformFolder } from "../../../scripts/build-package.ts";
import { addonCandidates } from "../../../src/native/index.ts";
import { PLATFORM_TARGETS, platformPackage } from "../../../src/native/platform.ts";
// @ts-expect-error bin/code-graph.js is plain JavaScript, with no declarations.
import * as launcher from "../../../bin/code-graph.js";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const launch = launcher as { platformPackage(platform: string, arch: string, musl: () => boolean): string | null; binaryName(platform: string): string };

test("the launcher and the addon's loader pick the same platform package for every platform, architecture and C library", () => {
  for (const platform of ["darwin", "linux", "win32", "freebsd"]) {
    for (const arch of ["arm64", "x64", "ia32"]) {
      for (const musl of [true, false]) {
        const picked = platformPackage(platform, arch, () => musl);
        expect({ platform, arch, musl, picked: launch.platformPackage(platform, arch, () => musl) }).toEqual({ platform, arch, musl, picked });
      }
    }
  }
  expect(platformPackage("linux", "x64", () => true)).toBe("@trustmybot/code-graph-linux-x64-musl");
  expect(platformPackage("linux", "arm64", () => false)).toBe("@trustmybot/code-graph-linux-arm64-gnu");
  expect(platformPackage("linux", "arm64", () => true)).toBeNull();
  expect(platformPackage("win32", "x64", () => false)).toBe("@trustmybot/code-graph-win32-x64-msvc");
});

test("each target's package is named for it, at the package's version, installed only on its os, cpu and libc, and holds the addon, the binary and the script", () => {
  expect(PLATFORM_TARGETS.map((t) => t.target)).toEqual(["darwin-arm64", "darwin-x64", "linux-x64-gnu", "linux-arm64-gnu", "linux-x64-musl", "win32-x64-msvc"]);
  for (const target of PLATFORM_TARGETS) {
    const manifest = JSON.parse(readFileSync(path.join(platformFolder(target), "package.json"), "utf8"));
    const files = platformFiles(target);
    expect(manifest.name).toBe(`@trustmybot/code-graph-${target.target}`);
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.os).toEqual([target.os]);
    expect(manifest.cpu).toEqual([target.cpu]);
    expect(manifest.libc).toEqual("libc" in target ? [target.libc] : undefined);
    expect(manifest.main).toBe(files.addon);
    expect(manifest.files).toEqual([files.addon, files.binary, files.script, "*.wasm"]);
    expect(files.binary).toBe(launch.binaryName(target.os));
  }
});

test("the main package names every platform package as an optional dependency at its own version", () => {
  expect(pkg.optionalDependencies as Record<string, string>).toEqual(Object.fromEntries(PLATFORM_TARGETS.map((t) => [`@trustmybot/code-graph-${t.target}`, pkg.version])));
});

test("the addon is a local build first, beside the module or in src/native when the module is a bundle in dist/, then the platform package", () => {
  expect(addonCandidates("/pkg/dist", "linux", "x64")).toEqual({
    local: ["/pkg/dist/code-graph.linux-x64.node", "/pkg/src/native/code-graph.linux-x64.node"],
    packageName: platformPackage("linux", "x64"),
  });
  expect(addonCandidates("/pkg/dist", "sunos", "x64").packageName).toBeNull();
});

test("a bundled script finds the wasm files it ships from its own folder, not the working folder", () => {
  const bundle = 'var grammar = "./sql-tables-1a2b.wasm";\nvar other = "./elsewhere.txt";\n';
  const anchored = anchorAssets(bundle, ["sql-tables-1a2b.wasm"]);
  expect(anchored).toContain('var grammar = __codeGraphAsset("./sql-tables-1a2b.wasm");');
  expect(anchored).toContain('var other = "./elsewhere.txt";');
  expect(anchored.startsWith('import { fileURLToPath as __codeGraphPath } from "node:url";\n')).toBe(true);
  expect(anchorAssets(bundle, [])).toBe(bundle);
});
