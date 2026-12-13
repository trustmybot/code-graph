// The `code-graph` command for the unit tests: the Rust binary (rust/cli), run as a process with the
// command line, the folder and the environment a test gives, its output handed to the test's `out`
// and `err` as the TypeScript command line's runCli handed it, before src/cli was deleted
// (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch").
import { ensureCliBinary } from "./native/cli-binary.ts";

/** Where a run writes and where it runs. */
export type Io = { out(text: string): void; err(text: string): void; cwd: string; env?: Record<string, string | undefined> };

/** Runs `code-graph <args>` in `io.cwd` and resolves to its exit code; each stream, less its last newline, goes to `out` or `err` when not empty. */
export async function runCli(args: readonly string[], io: Io): Promise<number> {
  const proc = Bun.spawn([ensureCliBinary(), ...args], {
    cwd: io.cwd,
    env: { ...process.env, ...io.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const trimmed = (text: string) => (text.endsWith("\n") ? text.slice(0, -1) : text);
  if (stdout !== "") io.out(trimmed(stdout));
  if (stderr !== "") io.err(trimmed(stderr));
  return code;
}
