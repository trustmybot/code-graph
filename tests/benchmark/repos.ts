// The benchmark's set (trustmybot/tmb#244), as CODE_GRAPH.md's Benchmark section names it: tmb's
// repo and public repos at fixed commits, one language each. A language with no module is not
// scored; Go joined with its module (trustmybot/tmb#352), Java with its (trustmybot/tmb#353), Rust with its (trustmybot/tmb#354), C and C++ with theirs (trustmybot/tmb#355). The repos are named here and in
// tests/lib/pinned-repo.ts only, never in the graph's code.
import { PINNED_DATASETTE, PINNED_TMB, PINNED_FLASK, PINNED_GIN, PINNED_HONO, PINNED_HTTPX, PINNED_JSOUP, PINNED_LEVELDB, PINNED_LIBUV, PINNED_REQUESTS, PINNED_RICH, PINNED_RIPGREP, type PinnedRepo, pinnedRepo } from "../lib/pinned-repo.ts";
import type { Language } from "./score.ts";

/**
 * tmb's pin, an example repo of the set. Every repo is at a fixed commit, tmb's included (CODE_GRAPH.md, Benchmark):
 * new code in tmb would otherwise move the scores with no change to the graph. The pin moves only
 * in a pull request that runs `bun tests/benchmark/run.ts --write`.
 */
export const TMB_PIN = PINNED_TMB;

/** A repo of the set: its pinned commit, and the public copy to fetch. */
export type BenchRepo = { repo: string; language: Language; pinned: { name: string; commit: string }; fetched: PinnedRepo };

export const BENCH_REPOS: readonly BenchRepo[] = [
  { repo: TMB_PIN.name, language: "typescript", pinned: TMB_PIN, fetched: TMB_PIN },
  { repo: PINNED_HONO.name, language: "typescript", pinned: PINNED_HONO, fetched: PINNED_HONO },
  { repo: PINNED_FLASK.name, language: "python", pinned: PINNED_FLASK, fetched: PINNED_FLASK },
  { repo: PINNED_DATASETTE.name, language: "python", pinned: PINNED_DATASETTE, fetched: PINNED_DATASETTE },
  { repo: PINNED_REQUESTS.name, language: "python", pinned: PINNED_REQUESTS, fetched: PINNED_REQUESTS },
  { repo: PINNED_RICH.name, language: "python", pinned: PINNED_RICH, fetched: PINNED_RICH },
  { repo: PINNED_HTTPX.name, language: "python", pinned: PINNED_HTTPX, fetched: PINNED_HTTPX },
  { repo: PINNED_GIN.name, language: "go", pinned: PINNED_GIN, fetched: PINNED_GIN },
  { repo: PINNED_JSOUP.name, language: "java", pinned: PINNED_JSOUP, fetched: PINNED_JSOUP },
  { repo: PINNED_RIPGREP.name, language: "rust", pinned: PINNED_RIPGREP, fetched: PINNED_RIPGREP },
  { repo: PINNED_LIBUV.name, language: "c", pinned: PINNED_LIBUV, fetched: PINNED_LIBUV },
  { repo: PINNED_LEVELDB.name, language: "cpp", pinned: PINNED_LEVELDB, fetched: PINNED_LEVELDB },
];

/**
 * Where a repo of the set is, and the commit to measure; or why it cannot be measured. A missing
 * copy or commit is an error: the benchmark never skips a repo and never falls back to another commit.
 */
export function locate(r: BenchRepo): { folder: string; ref: string } | { error: string } {
  const found = pinnedRepo(r.fetched);
  if ("folder" in found) return { folder: found.folder, ref: r.pinned.commit };
  return { error: "skip" in found ? found.skip : found.error };
}
