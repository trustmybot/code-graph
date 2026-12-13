// The platforms the package ships a prebuilt addon and binary for, one optional dependency each,
// named as napi-rs names them (docs/RUST_MIGRATION.md, "The boundary with tmb"). bin/code-graph.js
// picks the same package by the same rule; tests/unit/native/packaging.test.ts holds the two together.
import { existsSync, readFileSync } from "node:fs";

/** Each target: its npm/<target> folder and package suffix, and the os, cpu and libc npm installs it on. */
export const PLATFORM_TARGETS = [
  { target: "darwin-arm64", os: "darwin", cpu: "arm64" },
  { target: "darwin-x64", os: "darwin", cpu: "x64" },
  { target: "linux-x64-gnu", os: "linux", cpu: "x64", libc: "glibc" },
  { target: "linux-arm64-gnu", os: "linux", cpu: "arm64", libc: "glibc" },
  { target: "linux-x64-musl", os: "linux", cpu: "x64", libc: "musl" },
  { target: "win32-x64-msvc", os: "win32", cpu: "x64" },
] as const;

export type PlatformTarget = (typeof PLATFORM_TARGETS)[number];

/** The scope and stem of every platform package's name: `@trustmybot/code-graph-<target>`. */
export const PLATFORM_PACKAGE_PREFIX = "@trustmybot/code-graph-";

/** Whether this Linux machine's C library is musl: no glibc version in the process report, or an Alpine release file. */
export function isMusl(): boolean {
  const report = (process.report?.getReport?.() ?? null) as { header?: { glibcVersionRuntime?: string } } | null;
  if (report?.header !== undefined) return report.header.glibcVersionRuntime === undefined;
  if (existsSync("/etc/alpine-release")) return true;
  try {
    return readFileSync("/usr/bin/ldd", "utf8").includes("musl");
  } catch {
    return false;
  }
}

/** The target of a platform and architecture, or null when the package ships none for it. */
export function platformTarget(platform: string = process.platform, arch: string = process.arch, musl: () => boolean = isMusl): PlatformTarget | null {
  const libc = platform === "linux" ? (musl() ? "musl" : "glibc") : undefined;
  return PLATFORM_TARGETS.find((t) => t.os === platform && t.cpu === arch && ("libc" in t ? t.libc === libc : true)) ?? null;
}

/** The name of the platform package for a platform and architecture, or null when there is none. */
export function platformPackage(platform: string = process.platform, arch: string = process.arch, musl: () => boolean = isMusl): string | null {
  const target = platformTarget(platform, arch, musl);
  return target === null ? null : `${PLATFORM_PACKAGE_PREFIX}${target.target}`;
}
