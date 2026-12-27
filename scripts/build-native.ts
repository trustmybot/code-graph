// Builds the Node-API addon of the Rust core (rust/, docs/RUST_MIGRATION.md) and copies it to
// src/native/code-graph.<platform>-<arch>.node, where src/native/index.ts loads it; the same cargo
// run builds the standalone code-graph binary of rust/cli at rust/target/release/code-graph.
//   bun run build:native
//   bun run build:cli      the binary alone
// cargo is looked for on PATH, then in $CARGO_HOME/bin, then in ~/.cargo/bin: tmb's check runner
// has no ~/.cargo/bin on its PATH. scripts/test-rust.ts finds it the same way, through findCargo.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { nativeAddonPath } from "../src/native/index.ts";

/** The Cargo workspace of the Rust core. */
export const RUST_WORKSPACE = path.resolve(import.meta.dir, "..", "rust");

/** The path of cargo from PATH, $CARGO_HOME/bin or ~/.cargo/bin, the first that has it; throws naming the three when none does. */
export function findCargo(env: Record<string, string | undefined> = process.env, home: string = homedir(), platform: string = process.platform): string {
  const places = [
    ...(env.PATH ?? "").split(path.delimiter).filter((dir) => dir !== ""),
    ...(env.CARGO_HOME ? [path.join(env.CARGO_HOME, "bin")] : []),
    path.join(home, ".cargo", "bin"),
  ];
  for (const dir of places) {
    const cargo = path.join(dir, platform === "win32" ? "cargo.exe" : "cargo");
    if (statSync(cargo, { throwIfNoEntry: false })?.isFile()) return cargo;
  }
  throw new Error("cargo was not found on PATH, in $CARGO_HOME/bin or in ~/.cargo/bin; install Rust with rustup (https://rustup.rs) and run again");
}

/** An `include_str!("…")` or `include_bytes!("…")` of a literal path, which Rust reads relative to the file it is in. */
const INCLUDE = /\binclude_(?:str|bytes)!\s*\(\s*"([^"]+)"\s*\)/g;

/** A `path = "…"` entry of a Cargo.toml: a path dependency, or a target's own file, told apart by whether it names a crate folder. */
const CARGO_PATH = /^\s*(?:[\w-]+\s*=\s*\{[^}\n]*?\b)?path\s*=\s*"([^"]+)"/gm;

/** The files of the crate at `crate` its build reads: its src folder, the vendored sources its build.rs compiles, Cargo.toml and build.rs, and every file a Rust file of it includes. */
function crateSources(crate: string): string[] {
  const own = ["src", "vendor"]
    .map((folder) => path.join(crate, folder))
    .filter((folder) => existsSync(folder))
    .flatMap((folder) => readdirSync(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  const buildScript = path.join(crate, "build.rs");
  const files = existsSync(buildScript) ? [...own, buildScript] : own;
  const included = files
    .filter((file) => file.endsWith(".rs"))
    .flatMap((file) => [...readFileSync(file, "utf8").matchAll(INCLUDE)].map((match) => path.resolve(path.dirname(file), match[1]!)));
  return [...files, ...included, path.join(crate, "Cargo.toml")];
}

/** The crate folders the Cargo.toml of `crate` names as path dependencies. */
function pathDependencies(crate: string): string[] {
  const manifest = readFileSync(path.join(crate, "Cargo.toml"), "utf8");
  return [...manifest.matchAll(CARGO_PATH)]
    .map((match) => path.resolve(crate, match[1]!))
    .filter((dir) => existsSync(path.join(dir, "Cargo.toml")) && existsSync(path.join(dir, "src")));
}

/**
 * The files the addon is built from: each crate of the workspace, and each crate outside it that one names as a path
 * dependency (src/languages/sql/parser), with its src and vendor folders, Cargo.toml, build.rs and the files its Rust includes with
 * include_str! or include_bytes! (src/linguist/data, the lists under src/languages); and the workspace's Cargo.toml and Cargo.lock.
 */
export function addonSources(workspace: string): string[] {
  const pending = existsSync(workspace)
    ? readdirSync(workspace, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(path.join(workspace, entry.name, "src")))
        .map((entry) => path.join(workspace, entry.name))
    : [];
  const seen = new Set<string>();
  const files: string[] = [];
  for (let crate = pending.pop(); crate !== undefined; crate = pending.pop()) {
    if (seen.has(crate)) continue;
    seen.add(crate);
    files.push(...crateSources(crate));
    if (existsSync(path.join(crate, "Cargo.toml"))) pending.push(...pathDependencies(crate));
  }
  return [...new Set([...files, path.join(workspace, "Cargo.toml"), path.join(workspace, "Cargo.lock")])];
}

/** Whether the addon must be built: it is missing, or older than a file it is built from. */
export function nativeAddonIsStale(addon: string = nativeAddonPath(), workspace: string = RUST_WORKSPACE): boolean {
  const built = statSync(addon, { throwIfNoEntry: false });
  if (!built) return true;
  return addonSources(workspace).some((file) => (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) > built.mtimeMs);
}

/** Where cargo puts the standalone code-graph binary of rust/cli, built in release mode: code-graph.exe on Windows. */
export function cliBinaryPath(workspace: string = RUST_WORKSPACE, platform: string = process.platform): string {
  return path.join(workspace, "target", "release", platform === "win32" ? "code-graph.exe" : "code-graph");
}

/** Whether the binary must be built: it is missing, or older than a file of the workspace it is built from. */
export function cliBinaryIsStale(binary: string = cliBinaryPath(), workspace: string = RUST_WORKSPACE): boolean {
  return nativeAddonIsStale(binary, workspace);
}

/** Finds cargo, or prints why not and exits 1. */
export function cargoOrExit(): string {
  try {
    return findCargo();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

/**
 * Runs cargo in the workspace with `args`; exits the process with cargo's status when it fails.
 * cargo's own folder goes first on PATH, so the rustup proxies beside it (rustc, rustfmt, clippy) are found too.
 */
export function runCargo(cargo: string, args: string[]): void {
  const env = { ...process.env, PATH: [path.dirname(cargo), process.env.PATH ?? ""].join(path.delimiter) };
  const result = spawnSync(cargo, args, { cwd: RUST_WORKSPACE, stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** The file name cargo gives the crate's shared library on a platform. */
export function builtLibrary(platform: string = process.platform): string {
  switch (platform) {
    case "darwin":
      return "libcode_graph_core.dylib";
    case "linux":
      return "libcode_graph_core.so";
    case "win32":
      return "code_graph_core.dll";
    default:
      throw new Error(`no native build for platform ${platform}; build:native supports macOS, Linux and Windows`);
  }
}

/**
 * Set where the build is handed over ready made, as in ci.yml's shards: a build started there would
 * mean the hand-over failed, so it ends with why instead of taking minutes unseen.
 */
export const HANDED_OVER_ENV = "CODE_GRAPH_HANDED_OVER_BUILD";

function refuseWhenHandedOver(what: string): void {
  if (!process.env[HANDED_OVER_ENV]) return;
  console.error(`${what} is missing or older than its Rust sources, and ${HANDED_OVER_ENV} says it was handed over ready made; hand it over again, or unset ${HANDED_OVER_ENV} to build it here`);
  process.exit(1);
}

/** Builds the addon in release mode and copies it to where src/native/index.ts loads it. */
export function buildNative(): void {
  refuseWhenHandedOver(path.basename(nativeAddonPath()));
  const cargo = cargoOrExit();
  runCargo(cargo, ["build", "--release", "--locked"]);
  const built = path.join(RUST_WORKSPACE, "target", "release", builtLibrary());
  const addon = nativeAddonPath();
  copyFileSync(built, addon);
  console.log(`${path.relative(path.resolve(import.meta.dir, ".."), addon)}: built from ${path.relative(RUST_WORKSPACE, built)}`);
}

/** Builds the standalone code-graph binary in release mode, where cliBinaryPath() names it. */
export function buildCli(): void {
  refuseWhenHandedOver(path.basename(cliBinaryPath()));
  const cargo = cargoOrExit();
  runCargo(cargo, ["build", "--release", "--locked", "-p", "code-graph-cli"]);
  console.log(`${path.relative(path.resolve(import.meta.dir, ".."), cliBinaryPath())}: built`);
}

if (import.meta.main) {
  if (process.argv[2] === "cli") buildCli();
  else buildNative();
}
