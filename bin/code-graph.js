#!/usr/bin/env node
// The `code-graph` command (package.json's bin): it runs the Rust binary, with the same arguments,
// standard streams and exit code. Plain JavaScript that Node runs as it is, so the command needs no
// Bun. The binary is a local build first (rust/target/release, in a checkout), then the one in this
// platform's package, an optional dependency (npm/<target>). src/native/platform.ts picks the same
// package by the same rule; tests/unit/native/packaging.test.ts holds the two together.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Each target the package ships a binary for: its package suffix, and the os, cpu and libc it runs on. */
export const TARGETS = [
  { target: "darwin-arm64", os: "darwin", cpu: "arm64" },
  { target: "darwin-x64", os: "darwin", cpu: "x64" },
  { target: "linux-x64-gnu", os: "linux", cpu: "x64", libc: "glibc" },
  { target: "linux-arm64-gnu", os: "linux", cpu: "arm64", libc: "glibc" },
  { target: "linux-x64-musl", os: "linux", cpu: "x64", libc: "musl" },
  { target: "win32-x64-msvc", os: "win32", cpu: "x64" },
];

/** Whether this Linux machine's C library is musl: no glibc version in the process report, or an Alpine release file. */
export function isMusl() {
  const report = process.report?.getReport?.() ?? null;
  if (report?.header !== undefined) return report.header.glibcVersionRuntime === undefined;
  if (existsSync("/etc/alpine-release")) return true;
  try {
    return readFileSync("/usr/bin/ldd", "utf8").includes("musl");
  } catch {
    return false;
  }
}

/** The platform package for a platform and architecture, or null when the package ships none for it. */
export function platformPackage(platform = process.platform, arch = process.arch, musl = isMusl) {
  const libc = platform === "linux" ? (musl() ? "musl" : "glibc") : undefined;
  const found = TARGETS.find((t) => t.os === platform && t.cpu === arch && (t.libc === undefined || t.libc === libc));
  return found === undefined ? null : `@trustmybot/code-graph-${found.target}`;
}

/** The binary's file name on a platform. */
export function binaryName(platform = process.platform) {
  return platform === "win32" ? "code-graph.exe" : "code-graph";
}

/** The binary to run: a local build in this checkout, else the platform package's; null when neither is there. */
export function findBinary(root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) {
  const local = path.join(root, "rust", "target", "release", binaryName());
  if (existsSync(local)) return local;
  const name = platformPackage();
  if (name === null) return null;
  try {
    const manifest = createRequire(path.join(root, "package.json")).resolve(`${name}/package.json`);
    const binary = path.join(path.dirname(manifest), binaryName());
    return existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

/** The signals that ask a program to end, which the launcher passes on. */
const PASSED_ON = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Runs the binary with this process's arguments and streams, and ends as it ended. */
function main() {
  const binary = findBinary();
  if (binary === null) {
    const name = platformPackage();
    console.error(
      name === null
        ? `code-graph: no prebuilt binary for ${process.platform}-${process.arch}; build it from source with \`bun run build:cli\``
        : `code-graph: the binary for ${process.platform}-${process.arch} is not installed: ${name} is missing; reinstall @trustmybot/code-graph with its optional dependencies`,
    );
    process.exit(1);
  }
  const run = spawn(binary, process.argv.slice(2), { stdio: "inherit" });
  // The binary stops its language tools, then ends by the signal, and only then does the launcher.
  // A signal from the terminal reaches the binary twice, which acts on the first alone. On Windows
  // Ctrl+C reaches every program of the console by itself, and to pass it on would kill the binary.
  if (process.platform !== "win32") for (const signal of PASSED_ON) process.on(signal, () => run.kill(signal));
  run.on("error", (error) => {
    console.error(`code-graph: ${binary} did not run: ${error.message}`);
    process.exit(1);
  });
  run.on("exit", (code, signal) => {
    if (signal !== null) {
      // With no listener left the signal ends this process, as it ended the binary.
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }
    process.exit(code ?? 1);
  });
}

// Run as the command (npm's bin link resolves to this file), not when a test imports it.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
