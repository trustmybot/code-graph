// The real Pyrefly the Python tool tests run (rust/tools/src/pyrefly.rs; docs/RUST_MIGRATION.md,
// "Step 3: the build, by type"). Shared by python-tools.test.ts and build-types.test.ts.
import { spawnSync } from "node:child_process";
import path from "node:path";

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
