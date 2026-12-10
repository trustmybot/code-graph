// The ground truth for SQL's routines (trustmybot/tmb#141): sqlglot, an SQL parser written apart from the
// code graph's SQL rules and sqlparser-rs, run by sql_ground_truth.py. The script only parses the files it
// is given; it never runs them. sqlglot reads a text in one dialect, which the caller names. sqlglot is
// installed by the test setup at its pin (tests/lib/pinned-tools.ts), whatever the `python3` on PATH
// has installed.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { installSqlglot } from "../lib/pinned-tools.ts";

const SCRIPT = path.join(import.meta.dir, "sql_ground_truth.py");

/** sqlglot's answer for each file: its routines as `<kind> <name>@<start line>`, or why it could not parse the file. */
type FileAnswer = { routines: string[] } | { error: string };
export type SqlGroundTruth = { version: string; files: Record<string, FileAnswer> };

/** True when there is a `python3` on PATH to run the ground truth with. */
export function pythonFound(python = "python3"): boolean {
  return spawnSync(python, ["-I", "-c", ""], { encoding: "utf8" }).status === 0;
}

/** The pinned sqlglot's routines for the files at `files`, paths relative to `root`, read in `dialect` (sqlglot's name for it) by the `python3` on PATH. */
export async function sqlGroundTruth(root: string, dialect: string, files: readonly string[], python = "python3"): Promise<SqlGroundTruth> {
  const sqlglot = await installSqlglot(python);
  const run = spawnSync(python, ["-I", SCRIPT, sqlglot, dialect, ...files], { cwd: root, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  if (run.error !== undefined || run.status !== 0) throw new Error(`${python} ${SCRIPT} failed: ${run.error?.message ?? run.stderr}`);
  return JSON.parse(run.stdout) as SqlGroundTruth;
}
