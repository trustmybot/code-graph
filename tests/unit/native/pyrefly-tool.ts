// Python's tool on Pyrefly as a TypeScript LanguageTool, through the addon's Pyrefly adapter
// (rust/tools/src/pyrefly.rs): the one designed difference of the Rust build (docs/RUST_MIGRATION.md,
// "Step 3: the build, by type"), so a TypeScript build with it set as Python's tool is the Rust
// build's reference. Shared by python-tools.test.ts's recall gate and build-types.test.ts.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import type { LanguageTool, ToolAnswer } from "../../../src/languages/contract.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";

type PyreflyAddon = {
  pyreflySupported(report: string): boolean;
  pyreflyAnswer(input: string, program: string, repoDir?: string, searchPath?: string): string;
  pyreflyBuiltWith(repoDir: string, places: string[], program: string, searchPath?: string): string;
};

const addon = (): PyreflyAddon => createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;

/**
 * The real `pyrefly`: the one on PATH when it runs, else Homebrew's or a user install's; "" when
 * none runs.
 */
export const realPyrefly: string = (() => {
  const runs = (program: string): boolean => spawnSync(program, ["--version"], { encoding: "utf8" }).status === 0;
  for (const candidate of ["pyrefly", "/opt/homebrew/bin/pyrefly", "/usr/local/bin/pyrefly", path.join(process.env.HOME ?? "", ".local", "bin", "pyrefly")]) {
    if (!runs(candidate)) continue;
    if (candidate !== "pyrefly") return candidate;
    return spawnSync("sh", ["-c", "command -v pyrefly"], { encoding: "utf8" }).stdout.trim();
  }
  return "";
})();

/** The real `pyrefly`, or a failure naming the missing Pyrefly. */
export function pyrefly(): string {
  if (realPyrefly === "") throw new Error("no Pyrefly found: `pyrefly --version` fails on PATH and in Homebrew's and a user install's folders; these tests need a real Pyrefly");
  return realPyrefly;
}

/**
 * Python's tool for the build: Pyrefly through the addon, found by the find order as the Rust
 * adapter is. `userPlaces` adds the real Pyrefly's folder to the places searched; the Rust adapter
 * searches none of its own, so a build compared with the Rust one leaves it out.
 */
export function pyreflyLanguageTool(options: { userPlaces?: boolean } = {}): LanguageTool {
  const settings = (rel: string): boolean => rel === "pyrefly.toml" || rel === "pyproject.toml" || rel.endsWith("/pyrefly.toml") || rel.endsWith("/pyproject.toml");
  return {
    name: "Pyrefly",
    copy: {
      program: "pyrefly",
      what: "the `pyrefly` command",
      versionArgs: ["--version"],
      report: (output) => output.stdout.trim(),
      lowest: "Pyrefly 1.5",
      supported: (report) => addon().pyreflySupported(report),
      ...(options.userPlaces === false ? {} : { userPlaces: () => [path.dirname(pyrefly())] }),
      programInstalls: false,
    },
    reads: settings,
    // The environment is chosen for the repo by the PATH of the places, as the Rust build chooses it.
    open: (repoDir, found, _loadParsers, copyPlaces) => ({
      answer: (input, _note, readFrom) => {
        const files = [...input.files];
        const reads: Record<string, string> = {};
        const folders = new Set<string>(["."]);
        for (const [rel] of files) for (let dir = path.posix.dirname(rel); dir !== "." && !folders.has(dir); dir = path.posix.dirname(dir)) folders.add(dir);
        for (const dir of folders) {
          for (const name of ["pyrefly.toml", "pyproject.toml"]) {
            const rel = dir === "." ? name : `${dir}/${name}`;
            const text = input.read(rel);
            if (text !== undefined) reads[rel] = text;
          }
        }
        const out = JSON.parse(addon().pyreflyAnswer(JSON.stringify({ files, reads, nodes: input.nodes, calls: input.calls }), found.path, repoDir, copyPlaces?.searchPath ?? "")) as
          | { answers: ToolAnswer[]; readFrom: string[] }
          | { unavailable: string };
        if ("unavailable" in out) return out;
        readFrom(out.readFrom);
        return out.answers;
      },
    }),
    builtWith: (repoDir, places, found, copyPlaces) => JSON.parse(addon().pyreflyBuiltWith(repoDir, [...places], found.path, copyPlaces?.searchPath ?? "")) as { packages: string },
  };
}
