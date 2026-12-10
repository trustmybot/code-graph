// The ground truth for Perl's functions (trustmybot/tmb#141): PPI, a Perl parser written apart from the
// code graph's Perl rules, run by perl_ground_truth.pl. The script only parses the files it is given; it
// never runs or compiles them.
import { spawnSync } from "node:child_process";
import path from "node:path";

const SCRIPT = path.join(import.meta.dir, "perl_ground_truth.pl");

/** The answer of perl_ground_truth.pl for each file: its named subs with a body, as `qualified name@start line`. */
type FileAnswer = { functions: string[] } | { error: string };
export type PerlGroundTruth = { version: string; files: Record<string, FileAnswer> };

/** True when the `perl` on PATH can load PPI, the ground truth's parser. */
export function ppiFound(perl = "perl"): boolean {
  return spawnSync(perl, ["-MPPI", "-e1"], { encoding: "utf8" }).status === 0;
}

/** PPI's named subs for the files at `files`, paths relative to `root`, read by the `perl` on PATH. */
export function perlGroundTruth(root: string, files: readonly string[], perl = "perl"): PerlGroundTruth {
  const run = spawnSync(perl, [SCRIPT, ...files], { cwd: root, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  if (run.error !== undefined || run.status !== 0) throw new Error(`${perl} ${SCRIPT} failed: ${run.error?.message ?? run.stderr}`);
  return JSON.parse(run.stdout) as PerlGroundTruth;
}
