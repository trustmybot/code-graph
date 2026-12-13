// Builds the Node-API addon of the Rust core (rust/, docs/RUST_MIGRATION.md) and copies it to
// src/native/code-graph.<platform>-<arch>.node, where src/native/index.ts loads it; the same cargo
// run builds the standalone code-graph binary of rust/cli at rust/target/release/code-graph.
//   bun run build:native
//   bun run build:cli      the binary alone
// cargo is looked for on PATH, then in $CARGO_HOME/bin, then in ~/.cargo/bin: tmb's check runner
// has no ~/.cargo/bin on its PATH. scripts/test-rust.ts finds it the same way, through findCargo.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { nativeAddonPath } from "../src/native/index.ts";

/** The Cargo workspace of the Rust core. */
export const RUST_WORKSPACE = path.resolve(import.meta.dir, "..", "rust");

/** The path of cargo from PATH, $CARGO_HOME/bin or ~/.cargo/bin, the first that has it; throws naming the three when none does. */
export function findCargo(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const places = [
    ...(env.PATH ?? "").split(path.delimiter).filter((dir) => dir !== ""),
    ...(env.CARGO_HOME ? [path.join(env.CARGO_HOME, "bin")] : []),
    path.join(home, ".cargo", "bin"),
  ];
  for (const dir of places) {
    const cargo = path.join(dir, "cargo");
    if (statSync(cargo, { throwIfNoEntry: false })?.isFile()) return cargo;
  }
  throw new Error("cargo was not found on PATH, in $CARGO_HOME/bin or in ~/.cargo/bin; install Rust with rustup (https://rustup.rs) and run again");
}

/** The files the addon is built from: every file under the src folder of each crate of the workspace, each crate's Cargo.toml, and the workspace's Cargo.toml and Cargo.lock. */
function addonSources(workspace: string): string[] {
  const crates = existsSync(workspace)
    ? readdirSync(workspace, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(path.join(workspace, entry.name, "src")))
        .map((entry) => path.join(workspace, entry.name))
    : [];
  const files = crates.flatMap((crate) => {
    const inSources = readdirSync(path.join(crate, "src"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    return [...inSources, path.join(crate, "Cargo.toml")];
  });
  return [...files, path.join(workspace, "Cargo.toml"), path.join(workspace, "Cargo.lock")];
}

/** Whether the addon must be built: it is missing, or older than a file it is built from. */
export function nativeAddonIsStale(addon: string = nativeAddonPath(), workspace: string = RUST_WORKSPACE): boolean {
  const built = statSync(addon, { throwIfNoEntry: false });
  if (!built) return true;
  return addonSources(workspace).some((file) => (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) > built.mtimeMs);
}

/** Where cargo puts the standalone code-graph binary of rust/cli, built in release mode. */
export function cliBinaryPath(workspace: string = RUST_WORKSPACE): string {
  return path.join(workspace, "target", "release", "code-graph");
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

/** The file name cargo gives the crate's shared library on this platform. */
function builtLibrary(): string {
  switch (process.platform) {
    case "darwin":
      return "libcode_graph_core.dylib";
    case "linux":
      return "libcode_graph_core.so";
    default:
      throw new Error(`no native build for platform ${process.platform}; build:native supports macOS and Linux`);
  }
}

/** Builds the addon in release mode and copies it to where src/native/index.ts loads it. */
export function buildNative(): void {
  const cargo = cargoOrExit();
  runCargo(cargo, ["build", "--release", "--locked"]);
  const built = path.join(RUST_WORKSPACE, "target", "release", builtLibrary());
  const addon = nativeAddonPath();
  copyFileSync(built, addon);
  console.log(`${path.relative(path.resolve(import.meta.dir, ".."), addon)}: built from ${path.relative(RUST_WORKSPACE, built)}`);
}

/** Builds the standalone code-graph binary in release mode, where cliBinaryPath() names it. */
export function buildCli(): void {
  const cargo = cargoOrExit();
  runCargo(cargo, ["build", "--release", "--locked", "-p", "code-graph-cli"]);
  console.log(`${path.relative(path.resolve(import.meta.dir, ".."), cliBinaryPath())}: built`);
}

if (import.meta.main) {
  if (process.argv[2] === "cli") buildCli();
  else buildNative();
}
