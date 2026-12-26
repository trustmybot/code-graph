// A test over a saved answer of a pinned repo (pinned-repo.ts) runs only where the repo and all the
// answer was saved with are on the machine: the crates it uses, its compile database.
// Without them the language's tool answers differently and the comparison fails for no defect, so the
// test is skipped, and prints the repo and what is missing. With them it compares strictly. A language
// tool itself is no such need, and a test that needs one fails without it; but a repo that needs its
// crates is skipped too when no `rustc` runs, or `cargo metadata` fails for whatever reason, since
// nothing then says that the crates are there.
import { test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { findCargo } from "../../scripts/build-native.ts";
import { type PinnedRepo, pinnedRepo } from "./pinned-repo.ts";

/** What of one need of a saved answer is missing for the repo at `folder`, and how to get it; null when nothing is. */
export type Need = (folder: string) => string | null;

/** Where a build looks for a repo's compile database: DATABASE_PLACES of rust/tools/src/clangd.rs. */
export const DATABASE_PLACES = ["compile_commands.json", "build/compile_commands.json"] as const;

/** clangd's: the repo's compile database. */
export const compileDatabaseNeed: Need = (folder) =>
  DATABASE_PLACES.some((place) => existsSync(path.join(folder, place)))
    ? null
    : `no ${DATABASE_PLACES.join(" or ")}; run \`cmake -S ${folder} -B ${path.join(folder, "build")} -DCMAKE_EXPORT_COMPILE_COMMANDS=ON\``;

/** rust-analyzer's: every crate this platform needs, by Cargo's own word, asked offline. It builds nothing and writes no Cargo.lock. Missing too when no `rustc` runs, and when Cargo fails for another reason than a crate, whose first line it gives. */
export const cratesNeed: Need = (folder) => {
  const cargo = findCargo();
  const env = { ...process.env, PATH: [path.dirname(cargo), process.env.PATH ?? ""].join(path.delimiter), CARGO_TERM_COLOR: "never" };
  const host = /^host: (.+)$/m.exec(spawnSync("rustc", ["-vV"], { cwd: folder, encoding: "utf8", env }).stdout ?? "")?.[1];
  if (host === undefined) return "no rustc that runs, to tell which crates this platform needs";
  const asked = spawnSync(cargo, ["metadata", "--offline", "--locked", "--format-version", "1", "--filter-platform", host], { cwd: folder, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  if (asked.status === 0) return null;
  return `crates it depends on (${firstLine(asked.stderr)}); run \`cargo fetch --locked\` in ${folder}`;
};

function firstLine(text: string | null): string {
  return text?.trim().split("\n")[0]?.trim() || "it gives no reason";
}

/** A pinned repo and what its saved answer needs beside it. */
export type PinnedCase = { repo: PinnedRepo; needs?: readonly Need[] };

/**
 * Where each repo of `cases` is, when all of them and their needs are on the machine; else `skip`,
 * a line for each repo that lacks something, or `error`, for a checkout that is not the pinned one
 * (pinnedRepo).
 */
export function pinnedReady(cases: readonly PinnedCase[]): { folders: string[] } | { skip: string[] } | { error: string } {
  const folders: string[] = [];
  const skip: string[] = [];
  for (const { repo, needs = [] } of cases) {
    const found = pinnedRepo(repo);
    if ("error" in found) return { error: found.error };
    if ("skip" in found) {
      skip.push(found.skip);
      continue;
    }
    folders.push(found.folder);
    const missing = needs.map((need) => need(found.folder)).filter((lacks) => lacks !== null);
    if (missing.length > 0) skip.push(`${repo.name} at ${found.folder} is missing: ${missing.join("; ")}`);
  }
  return skip.length > 0 ? { skip } : { folders };
}

/** The test `name` over the saved answers of `cases`, run with their folders in order; skipped, printing each repo and what is missing, when the machine lacks something. */
export function pinnedTest(name: string, cases: readonly PinnedCase[], run: (...folders: string[]) => void | Promise<void>, timeout?: number): void {
  const ready = pinnedReady(cases);
  if ("skip" in ready) for (const line of ready.skip) console.warn(`skipped: ${name}: ${line}`);
  test.skipIf("skip" in ready)(
    name,
    async () => {
      if ("error" in ready) throw new Error(ready.error);
      if ("folders" in ready) await run(...ready.folders);
    },
    timeout,
  );
}
