// `bun run build:package`: makes the package ready to pack from this machine's local build, as
// @swc/core ships (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"):
// - dist/: the package's two entry points bundled for Node, which package.json's exports name for
//   every runtime but Bun (Node does not run TypeScript files inside node_modules);
// - npm/<target>/: this machine's platform package, the optional dependency that holds the native
//   addon, the `code-graph` binary, and typescript-process.js, the TypeScript compiler's process
//   (src/languages/typescript/process.ts) bundled with the wasm files it loads.
// The addon and the binary are built first when missing or older than their Rust sources. Only this
// machine's target is assembled: the others are built on their own machines. The one exception is
// `<target> --cross-macos`, which builds the other macOS target on a Mac: its addon and binary are
// compiled for the other cpu, signed ad hoc and checked, never run (docs/RELEASE.md, section 3a).
// With the argument `dist`, only dist/ is built; with `verify`, nothing is built and every platform
// package is checked for its addon, binary and script.
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildCli, buildNative, builtLibrary, cargoOrExit, cliBinaryIsStale, cliBinaryPath, nativeAddonIsStale, runCargo, RUST_WORKSPACE } from "./build-native.ts";
import { nativeAddonPath } from "../src/native/index.ts";
import { PLATFORM_TARGETS, platformTarget, type PlatformTarget } from "../src/native/platform.ts";
import { SHIPPED_TYPESCRIPT_SCRIPT } from "../src/native/typescript-process-path.ts";

/** This repo's root folder. */
const ROOT = path.resolve(import.meta.dir, "..");

/** Where the Node bundles of the package's entry points go. */
export const DIST = path.join(ROOT, "dist");

/** The folder of a target's platform package. */
export function platformFolder(target: PlatformTarget): string {
  return path.join(ROOT, "npm", target.target);
}

/** The files a target's platform package holds besides its package.json and the wasm files of its script. */
export function platformFiles(target: PlatformTarget): { addon: string; binary: string; script: string } {
  return { addon: `code-graph.${target.target}.node`, binary: target.os === "win32" ? "code-graph.exe" : "code-graph", script: SHIPPED_TYPESCRIPT_SCRIPT };
}

/**
 * Makes each asset path a bundle names absolute from the bundle's own folder: Bun writes a file
 * imported `with { type: "file" }` as a path relative to the working folder, and the script runs from another.
 */
export function anchorAssets(bundle: string, assets: string[]): string {
  let text = bundle;
  for (const asset of assets) text = text.replaceAll(JSON.stringify(`./${asset}`), `__codeGraphAsset(${JSON.stringify(`./${asset}`)})`);
  if (text === bundle) return bundle;
  const helper = 'import { fileURLToPath as __codeGraphPath } from "node:url";\nconst __codeGraphAsset = (file) => __codeGraphPath(new URL(file, import.meta.url));\n';
  if (!text.startsWith("#!")) return helper + text;
  // The helper goes after the shebang line, which must stay the file's first.
  const shebangEnd = text.indexOf("\n");
  if (shebangEnd === -1) return `${text}\n${helper}`;
  return text.slice(0, shebangEnd + 1) + helper + text.slice(shebangEnd + 1);
}

/** Bundles entry points for Node into a folder, failing loudly; returns the files written. */
async function bundle(entrypoints: string[], outdir: string, rootFolder: string, external: string[]): Promise<string[]> {
  const built = await Bun.build({ entrypoints, outdir, root: rootFolder, target: "node", format: "esm", external, packages: "external" });
  if (!built.success) throw new AggregateError(built.logs, `bundling ${entrypoints.join(", ")} failed`);
  return built.outputs.map((output) => output.path);
}

/** Bundles src/index.ts and src/mcp/index.ts for Node into `outdir`, dist/ when absent, emptied first. */
export async function buildDist(outdir: string = DIST): Promise<string[]> {
  rmSync(outdir, { recursive: true, force: true });
  return bundle([path.join(ROOT, "src", "index.ts"), path.join(ROOT, "src", "mcp", "index.ts")], outdir, path.join(ROOT, "src"), ["bun:sqlite"]);
}

/**
 * Bundles the TypeScript compiler's process (src/languages/typescript/process.ts) into `folder` as
 * typescript-process.js, with the wasm files it loads beside it, found from the script's own folder;
 * returns the script's path. A host compiled with `bun build --compile` ships these files beside its
 * binary (docs/RUST_MIGRATION.md, "A host compiled into one binary").
 */
export async function bundleTypescriptProcess(folder: string): Promise<string> {
  const written = await bundle([path.join(ROOT, "src", "languages", "typescript", "process.ts")], folder, path.join(ROOT, "src", "languages", "typescript"), []);
  const script = written.find((file) => file.endsWith(".js"))!;
  const assets = written.filter((file) => file !== script).map((file) => path.basename(file));
  const shipped = path.join(folder, SHIPPED_TYPESCRIPT_SCRIPT);
  writeFileSync(shipped, anchorAssets(readFileSync(script, "utf8"), assets));
  if (path.resolve(script) !== shipped) rmSync(script);
  return shipped;
}

/** The files of a target's platform package missing from `folder`, npm/<target> when absent: its addon, binary and script. */
export function missingPlatformFiles(target: PlatformTarget, folder: string = platformFolder(target)): string[] {
  return Object.values(platformFiles(target)).filter((file) => !existsSync(path.join(folder, file)));
}

/** The flag that lets a Mac build the macOS target of the other cpu. */
export const CROSS_MACOS_FLAG = "--cross-macos";

/** Why this machine does not assemble `target`, or null when it does: its own target, or the other macOS one with the flag. */
export function buildRefusal(target: PlatformTarget, here: PlatformTarget | null, crossMacos: boolean): string | null {
  if (here?.target === target.target) return null;
  const otherMac = here?.os === "darwin" && target.os === "darwin";
  if (otherMac && crossMacos) return null;
  const hint = otherMac ? `; ${CROSS_MACOS_FLAG} builds it here without running it` : "";
  return `npm/${target.target} is assembled on its own machine: this one builds ${here?.target ?? "no target"}${hint}`;
}

/** What Rust and lipo call each macOS cpu. */
const MACOS_CPUS = {
  arm64: { triple: "aarch64-apple-darwin", arch: "arm64" },
  x64: { triple: "x86_64-apple-darwin", arch: "x86_64" },
} as const;

/** Runs one of macOS's tools, throwing with its output when it fails; returns its stdout. */
function runTool(command: string[]): string {
  const done = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(`\`${command.join(" ")}\` failed with exit code ${done.exitCode}: ${done.stderr.toString().trim()}`);
  return done.stdout.toString();
}

/** Throws unless `file` is Mach-O for `cpu` alone and its signature, ad hoc or better, is valid; never runs it. */
export function checkMacosFile(file: string, cpu: keyof typeof MACOS_CPUS, run: (command: string[]) => string = runTool): void {
  const archs = run(["lipo", "-archs", file]).trim();
  if (archs !== MACOS_CPUS[cpu].arch) throw new Error(`${file} is built for ${archs}, not ${MACOS_CPUS[cpu].arch}`);
  run(["codesign", "-v", file]);
}

/** Compiles the addon and the binary for the macOS cpu `cpu`; returns where cargo put them. */
function buildForMacosCpu(cpu: keyof typeof MACOS_CPUS): { addon: string; binary: string } {
  const { triple } = MACOS_CPUS[cpu];
  runCargo(cargoOrExit(), ["build", "--release", "--locked", "--target", triple]);
  const release = path.join(RUST_WORKSPACE, "target", triple, "release");
  return { addon: path.join(release, builtLibrary("darwin")), binary: path.join(release, "code-graph") };
}

/** Builds the addon and the binary for this machine when missing or stale; returns where they are. */
function buildForThisMachine(): { addon: string; binary: string } {
  if (nativeAddonIsStale()) buildNative();
  if (cliBinaryIsStale()) buildCli();
  return { addon: nativeAddonPath(), binary: cliBinaryPath() };
}

/** Assembles a platform package in npm/<target>/ from a local build: this machine's, or with `cross` the other macOS cpu's. */
export async function buildPlatformPackage(target: PlatformTarget, cross = false): Promise<string[]> {
  const folder = platformFolder(target);
  const manifest = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as { name: string; version: string };
  const main = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string; optionalDependencies?: Record<string, string> };
  if (manifest.version !== main.version) throw new Error(`${manifest.name} is at ${manifest.version} but @trustmybot/code-graph is at ${main.version}: a platform package's version is the package's`);
  if (main.optionalDependencies?.[manifest.name] !== main.version) throw new Error(`package.json's optionalDependencies must name ${manifest.name} at ${main.version}`);
  const built = cross && target.os === "darwin" ? buildForMacosCpu(target.cpu) : buildForThisMachine();
  for (const entry of readdirSync(folder)) if (entry !== "package.json") rmSync(path.join(folder, entry), { recursive: true, force: true });
  const files = platformFiles(target);
  copyFileSync(built.addon, path.join(folder, files.addon));
  copyFileSync(built.binary, path.join(folder, files.binary));
  if (cross && target.os === "darwin") {
    for (const file of [files.addon, files.binary].map((name) => path.join(folder, name))) {
      // Apple Silicon refuses to run an unsigned program, and the linker does not sign for every cpu.
      runTool(["codesign", "--force", "--sign", "-", file]);
      checkMacosFile(file, target.cpu);
      console.log(`${path.relative(ROOT, file)}: ${MACOS_CPUS[target.cpu].arch}, signature valid, not run`);
    }
  }
  await bundleTypescriptProcess(folder);
  return readdirSync(folder).sort();
}

if (import.meta.main && process.argv[2] === "verify") {
  // `bun scripts/build-package.ts verify`: every platform package holds its addon, binary and
  // script, as a release's publish job checks once the build jobs' packages are in npm/.
  const missing = PLATFORM_TARGETS.flatMap((target) => missingPlatformFiles(target).map((file) => `npm/${target.target}/${file}`));
  if (missing.length > 0) {
    console.error(`the platform packages are incomplete; missing: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`npm: ${PLATFORM_TARGETS.map((target) => target.target).join(", ")} hold their addon, binary and script`);
} else if (import.meta.main && process.argv[2] === "dist") {
  // `bun scripts/build-package.ts dist`: dist/ alone, as a release's publish job builds it for the
  // main package once every platform package has been built on its own machine.
  const dist = await buildDist();
  console.log(`dist: ${dist.map((file) => path.relative(DIST, path.resolve(DIST, file))).join(", ")}`);
} else if (import.meta.main) {
  const args = process.argv.slice(2);
  const crossMacos = args.includes(CROSS_MACOS_FLAG);
  const asked = args.find((arg) => arg !== CROSS_MACOS_FLAG);
  const here = platformTarget();
  const target = asked === undefined ? here : (PLATFORM_TARGETS.find((t) => t.target === asked) ?? null);
  if (target === null) {
    console.error(asked === undefined ? `no platform package for ${process.platform}-${process.arch}` : `no platform package named ${asked}; the targets are ${PLATFORM_TARGETS.map((t) => t.target).join(", ")}`);
    process.exit(1);
  }
  const refusal = buildRefusal(target, here, crossMacos);
  if (refusal !== null) {
    console.error(refusal);
    process.exit(1);
  }
  const dist = await buildDist();
  console.log(`dist: ${dist.map((file) => path.relative(DIST, path.resolve(DIST, file))).join(", ")}`);
  const files = await buildPlatformPackage(target, target.target !== here?.target);
  console.log(`npm/${target.target}: ${files.join(", ")}`);
  if (!existsSync(path.join(platformFolder(target), platformFiles(target).binary))) process.exit(1);
}
