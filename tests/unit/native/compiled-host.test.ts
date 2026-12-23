// A host compiled into one binary with `bun build --compile`, as tmb ships its own (docs/RUST_MIGRATION.md,
// "A host compiled into one binary"): the bundler follows the loader's require of this platform's
// package and embeds the addon, and the host supplies the TypeScript compiler's process script as
// typescript-process.js beside its binary, or by CODE_GRAPH_TYPESCRIPT_SCRIPT. The binary runs from a
// folder with no node_modules. Skipped where `bun build --compile` cannot run.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundleTypescriptProcess } from "../../../scripts/build-package.ts";
import { BASE_LAYER, buildLayer, openGraphDb } from "../../../src/index.ts";
import { platformTarget } from "../../../src/native/platform.ts";
import { TYPESCRIPT_SCRIPT_ENV } from "../../../src/native/typescript-process-path.ts";
import { dependencyFolder } from "../../lib/pinned-tools.ts";
import { gitRepo } from "../../lib/project.ts";
import { installPackage, SHOP_FILES } from "./installed-package.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

// Compiling a host takes seconds, and its type-based build starts the TypeScript compiler.
setDefaultTimeout(300_000);

/** The host: `find <repo>` prints the names `find` answers for "total"; `build <repo> <stateDir>` builds a type-based layer and prints its stats. */
const HOST = `import * as cg from "@trustmybot/code-graph";
const [command, repo, stateDir] = process.argv.slice(2);
const db = cg.openGraphDb(repo);
try {
  if (command === "find") {
    console.log(JSON.stringify(cg.find(db, cg.BASE_LAYER, "total").map((hit) => hit.name)));
  } else {
    const commit = cg.resolveCommit(repo, "HEAD");
    const places = { searchPath: process.env.PATH ?? "", stateDir };
    console.log(JSON.stringify(await cg.buildLayer(db, repo, commit, "typed", { strategy: "type-based", force: true, places })));
  }
} finally {
  db.close();
}
`;

/** The copy of the TypeScript compiler at code-graph's pin, which a type-based build loads. */
const COMPILER = dependencyFolder("typescript5");

let scratch: string;
/** The compiled host in a folder with no node_modules, or why it could not be compiled. */
let compiled: { binary: string } | { skip: string };

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-compiled-host-")));
  if (platformTarget() === null) {
    compiled = { skip: `the package has no platform package for ${process.platform}-${process.arch}` };
    return;
  }
  const source = path.join(scratch, "source");
  await installPackage(source);
  writeFileSync(path.join(source, "host.ts"), HOST);
  const built = spawnSync("bun", ["build", "--compile", "host.ts", "--outfile", path.join(source, "host")], { cwd: source, encoding: "utf8", timeout: 240_000 });
  if (built.status !== 0) {
    compiled = { skip: `bun build --compile did not run: ${built.error?.message ?? built.stderr.trim()}` };
    return;
  }
  const elsewhere = path.join(scratch, "elsewhere");
  mkdirSync(elsewhere);
  const binary = path.join(elsewhere, "host");
  renameSync(path.join(source, "host"), binary);
  rmSync(source, { recursive: true, force: true });
  compiled = { binary };
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs the compiled host from its own folder; `env` adds to the environment. */
function runHost(binary: string, args: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync(binary, args, { cwd: path.dirname(binary), encoding: "utf8", timeout: 240_000, env: { ...process.env, ...env } });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** A git repo of SHOP_FILES in the scratch folder. */
function shop(name: string): string {
  const repo = path.join(scratch, name);
  gitRepo(repo, SHOP_FILES);
  return repo;
}

/** A state folder whose tools folder holds the pinned compiler, when it is installed. */
function stateWithCompiler(): { stateDir: string; compiler: boolean } {
  const stateDir = privateStateDir();
  mkdirSync(path.join(stateDir, "tools"), { recursive: true });
  const compiler = existsSync(path.join(COMPILER, "package.json"));
  if (compiler) symlinkSync(COMPILER, path.join(stateDir, "tools", "typescript"), "dir");
  return { stateDir, compiler };
}

/** A type-based build's stats ran the compiler's process: TypeScript is in what it was built with, and no note says the script or the addon is missing. */
function expectRanTheProcess(run: { status: number | null; stdout: string; stderr: string }, compiler: boolean): void {
  expect(run.stderr).not.toContain("not installed");
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: expect.any(String) });
  const stats = JSON.parse(run.stdout) as { strategy: string; strategyNote: string | null; builtWith: string | null };
  expect(stats.strategy).toBe("type-based");
  expect(stats.strategyNote ?? "").not.toContain("process script is not set");
  if (compiler) {
    expect(stats.builtWith ?? "").toContain("typescript");
    expect(stats.strategyNote ?? "").not.toContain("TypeScript");
  } else {
    console.warn("the pinned TypeScript compiler is not installed: the compiled host's build is checked only to get past the process script");
  }
}

test("a compiled host run from a folder with no node_modules loads the embedded addon and answers a lookup on a graph", async () => {
  if ("skip" in compiled) {
    console.warn(`skipped: ${compiled.skip}`);
    return;
  }
  const repo = path.join(scratch, "lookup");
  const commit = gitRepo(repo, SHOP_FILES);
  const db = openGraphDb(repo);
  try {
    await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "name-based" });
  } finally {
    db.close();
  }
  expect(existsSync(path.join(path.dirname(compiled.binary), "node_modules"))).toBe(false);
  const run = runHost(compiled.binary, ["find", repo]);
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
  expect(JSON.parse(run.stdout)).toContain("total");
});

test("a compiled host runs the TypeScript compiler's process from typescript-process.js beside its binary", async () => {
  if ("skip" in compiled) {
    console.warn(`skipped: ${compiled.skip}`);
    return;
  }
  const folder = path.dirname(compiled.binary);
  await bundleTypescriptProcess(folder);
  try {
    const { stateDir, compiler } = stateWithCompiler();
    expectRanTheProcess(runHost(compiled.binary, ["build", shop("typed-beside"), stateDir], { [TYPESCRIPT_SCRIPT_ENV]: "" }), compiler);
  } finally {
    rmSync(path.join(folder, "typescript-process.js"), { force: true });
  }
});

test("a compiled host runs the TypeScript compiler's process from the script CODE_GRAPH_TYPESCRIPT_SCRIPT names", async () => {
  if ("skip" in compiled) {
    console.warn(`skipped: ${compiled.skip}`);
    return;
  }
  const scripts = path.join(scratch, "scripts");
  const script = await bundleTypescriptProcess(scripts);
  const { stateDir, compiler } = stateWithCompiler();
  expectRanTheProcess(runHost(compiled.binary, ["build", shop("typed-named"), stateDir], { [TYPESCRIPT_SCRIPT_ENV]: script }), compiler);
});

test("a compiled host given no process script builds TypeScript by name and says the script is not set", () => {
  if ("skip" in compiled) {
    console.warn(`skipped: ${compiled.skip}`);
    return;
  }
  expect(existsSync(path.join(path.dirname(compiled.binary), "typescript-process.js"))).toBe(false);
  const { stateDir } = stateWithCompiler();
  const run = runHost(compiled.binary, ["build", shop("typed-none"), stateDir], { [TYPESCRIPT_SCRIPT_ENV]: "" });
  expect(run.status).toBe(0);
  const stats = JSON.parse(run.stdout) as { strategyNote: string | null; builtWith: string | null };
  expect(stats.strategyNote ?? "").toContain("process script is not set");
});
