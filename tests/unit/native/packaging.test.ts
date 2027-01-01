// The package ships as @swc/core does (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"):
// one optional dependency per platform, in npm/<target>, holding the native addon, the `code-graph`
// binary and the TypeScript compiler's process script; the addon's loader and the command's launcher
// pick the same package for a machine.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import { cliBinaryPath } from "../../../scripts/build-native.ts";
import { anchorAssets, platformFiles, platformFolder } from "../../../scripts/build-package.ts";
import { BASE_LAYER, buildLayer, openGraphDb } from "../../../src/index.ts";
import { addonCandidates, requirePlatformPackage } from "../../../src/native/index.ts";
import { PLATFORM_TARGETS, platformPackage } from "../../../src/native/platform.ts";
import { ensureCliBinary } from "./cli-binary.ts";
import { CRATE_VERSION } from "./frozen-repos.ts";
import { installPackage, SHOP_FILES } from "./installed-package.ts";
import { ROOT } from "./parity.ts";
import { gitRepo } from "../../lib/project.ts";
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

test("a bundled script keeps its shebang the first line, the asset helper after it", () => {
  const helperStart = 'import { fileURLToPath as __codeGraphPath } from "node:url";\n';
  const script = '#!/usr/bin/env node\nvar grammar = "./g.wasm";\nvar again = "./g.wasm";\n';
  const anchored = anchorAssets(script, ["g.wasm"]);
  expect(anchored.startsWith(`#!/usr/bin/env node\n${helperStart}`)).toBe(true);
  expect(anchored.split("\n").filter((line) => line.startsWith("#!"))).toHaveLength(1);
  expect(anchored.match(/__codeGraphAsset\("\.\/g\.wasm"\)/g)).toHaveLength(2);
});

test("bin/code-graph.js runs the binary on Node with the same arguments, output and exit code", () => {
  ensureCliBinary();
  const launch = (args: string[]) => spawnSync("node", [path.join(ROOT, "bin", "code-graph.js"), ...args], { encoding: "utf8", timeout: 60_000 });
  const direct = (args: string[]) => spawnSync(cliBinaryPath(), args, { encoding: "utf8", timeout: 60_000 });
  for (const args of [["--help"], ["no-such-command"]]) {
    const [viaLauncher, viaBinary] = [launch(args), direct(args)];
    expect({ status: viaLauncher.status, stdout: viaLauncher.stdout, stderr: viaLauncher.stderr }).toEqual({ status: viaBinary.status, stdout: viaBinary.stdout, stderr: viaBinary.stderr });
  }
  expect(direct(["no-such-command"]).status).toBe(2);
});

/** Runs `check` with a copy of the binary in a folder of its own, outside any git repo. */
function withBinaryCopy(check: (binary: string, folder: string) => void): void {
  ensureCliBinary();
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-version-")));
  try {
    const folder = path.join(scratch, "package");
    mkdirSync(folder);
    const binary = path.join(folder, launch.binaryName(process.platform));
    copyFileSync(cliBinaryPath(), binary);
    check(binary, folder);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function printed(binary: string, flag: string): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(binary, [flag], { cwd: tmpdir(), encoding: "utf8", timeout: 60_000 });
  return { status, stdout, stderr };
}

const prints = (line: string) => ({ status: 0, stdout: `${line}\n`, stderr: "" });

test("--version and -V print the version of the platform package.json beside the binary, for every target", () => {
  withBinaryCopy((binary, folder) => {
    for (const { target } of PLATFORM_TARGETS) {
      writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: `@trustmybot/code-graph-${target}`, version: "9.8.7-rc.2" }));
      for (const flag of ["--version", "-V"]) expect({ target, flag, ...printed(binary, flag) }).toEqual({ target, flag, ...prints("code-graph 9.8.7-rc.2") });
    }
  });
});

test.skipIf(process.platform === "win32")("--version through a symlink reads the package.json beside the real binary, not beside the link", () => {
  withBinaryCopy((binary, folder) => {
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "@trustmybot/code-graph-darwin-arm64", version: "9.8.7" }));
    const bin = path.join(path.dirname(folder), "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "package.json"), JSON.stringify({ name: "@trustmybot/code-graph-darwin-arm64", version: "1.1.1" }));
    const link = path.join(bin, "code-graph");
    symlinkSync(binary, link);
    expect(printed(link, "--version")).toEqual(prints("code-graph 9.8.7"));
  });
});

test("--version is the crate's version, marked a local build, with no platform package.json it can read beside the binary", () => {
  const local = prints(`code-graph ${CRATE_VERSION} (local build)`);
  withBinaryCopy((binary, folder) => {
    const manifest = path.join(folder, "package.json");
    expect(printed(binary, "--version")).toEqual(local);
    const unusable = {
      "the main package": JSON.stringify({ name: "@trustmybot/code-graph", version: "9.8.7" }),
      "a target with no package": JSON.stringify({ name: "@trustmybot/code-graph-docs", version: "9.8.7" }),
      "another package": JSON.stringify({ name: "shop", version: "9.8.7" }),
      "no name": JSON.stringify({ version: "9.8.7" }),
      "no version": JSON.stringify({ name: "@trustmybot/code-graph-darwin-arm64" }),
      "an empty version": JSON.stringify({ name: "@trustmybot/code-graph-darwin-arm64", version: "" }),
      "broken JSON": '{ "name": "@trustmybot/code-graph-darwin-arm64", "version": "9.8.7"',
      "an empty file": "",
    };
    for (const [holds, text] of Object.entries(unusable)) {
      writeFileSync(manifest, text);
      expect({ holds, ...printed(binary, "--version") }).toEqual({ holds, ...local });
    }
    rmSync(manifest);
    mkdirSync(manifest);
    expect(printed(binary, "--version")).toEqual(local);
  });
});

test("the binary's MCP server reports the version --version prints, a local build's without its mark", () => {
  withBinaryCopy((binary, folder) => {
    const repo = path.join(path.dirname(folder), "shop");
    gitRepo(repo, SHOP_FILES);
    const served = (): unknown => {
      const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } };
      const { stdout, stderr } = spawnSync(binary, ["mcp"], { cwd: repo, encoding: "utf8", input: `${JSON.stringify(initialize)}\n`, timeout: 60_000 });
      if (stdout === "") throw new Error(`the server answered nothing; stderr: ${stderr}`);
      return (JSON.parse(stdout) as { result: { serverInfo: unknown } }).result.serverInfo;
    };
    expect(served()).toEqual({ name: "code-graph", version: CRATE_VERSION });
    for (const version of ["9.8.7-rc.2", "9.8.7"]) {
      writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "@trustmybot/code-graph-darwin-arm64", version }));
      expect(printed(binary, "--version")).toEqual(prints(`code-graph ${version}`));
      expect(served()).toEqual({ name: "code-graph", version });
    }
  });
});

test("the loader requires each target's platform package by its name written out, so a bundler can embed it", () => {
  const source = readFileSync(path.join(ROOT, "src", "native", "index.ts"), "utf8");
  for (const target of PLATFORM_TARGETS) expect(source).toContain(`require("@trustmybot/code-graph-${target.target}")`);
  expect(() => requirePlatformPackage("win32-x64-msvc")).toThrow("@trustmybot/code-graph-win32-x64-msvc");
});

test("the installed package on Node loads this platform's addon from its package and answers a lookup", async () => {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-installed-node-")));
  try {
    const repo = path.join(scratch, "shop");
    const commit = gitRepo(repo, SHOP_FILES);
    const db = openGraphDb(repo);
    try {
      await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "name-based" });
    } finally {
      db.close();
    }
    const host = path.join(scratch, "host");
    await installPackage(host, { dist: true });
    writeFileSync(
      path.join(host, "host.mjs"),
      'import * as cg from "@trustmybot/code-graph";\nconst db = cg.openGraphDb(process.argv[2]);\nconsole.log(JSON.stringify(cg.find(db, cg.BASE_LAYER, "total").map((hit) => hit.name)));\ndb.close();\n',
    );
    const run = spawnSync("node", [path.join(host, "host.mjs"), repo], { cwd: host, encoding: "utf8", timeout: 60_000 });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: expect.any(String) });
    expect(JSON.parse(run.stdout)).toContain("total");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
