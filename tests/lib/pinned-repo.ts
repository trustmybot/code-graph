// The public repos the code graph's tests read, each pinned to one commit: tmb for the benchmark's
// own TypeScript repo and, at the commit the code graph was copied from, for the tests about tmb's own
// code; hono for the coverage
// test (trustmybot/tmb#247) and the link check (trustmybot/tmb#242), so a form of TypeScript code-graph's
// own code does not use is still caught, flask, datasette, requests, rich and httpx for the benchmark's Python
// (trustmybot/tmb#244), gin for its Go (trustmybot/tmb#352), jsoup for its Java (trustmybot/tmb#353), ripgrep for its
// Rust (trustmybot/tmb#354), and libuv and leveldb for its C and C++ (trustmybot/tmb#355).
//
//   bun tests/lib/pinned-repo.ts [folder]          fetch hono at the pinned commit (one shallow fetch)
//   bun tests/lib/pinned-repo.ts <name> [folder]   fetch the pinned repo of that name
//
// A test reads a repo from its variable (CODE_GRAPH_PINNED_TMB, CODE_GRAPH_PINNED_TMB_SOURCE, CODE_GRAPH_PINNED_HONO, CODE_GRAPH_PINNED_FLASK, CODE_GRAPH_PINNED_DATASETTE, CODE_GRAPH_PINNED_REQUESTS,
// CODE_GRAPH_PINNED_RICH, CODE_GRAPH_PINNED_HTTPX, CODE_GRAPH_PINNED_GIN,
// CODE_GRAPH_PINNED_JSOUP, CODE_GRAPH_PINNED_RIPGREP, CODE_GRAPH_PINNED_LIBUV, CODE_GRAPH_PINNED_LEVELDB) when set, else from the cache folder below, and is skipped, saying why, when the variable is
// unset and the cache folder missing. The tests never use the network: CI fetches the repo in a
// step before the test runs (.github/workflows/ci.yml).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type PinnedRepo = { name: string; url: string; commit: string; env: string };

export const PINNED_TMB: PinnedRepo = {
  name: "tmb",
  url: "https://github.com/trustmybot/tmb.git",
  commit: "8ee804de3ced5ccd6555237be8dac8815c70ce04",
  env: "CODE_GRAPH_PINNED_TMB",
};

/**
 * tmb at the commit the code graph was copied from: the tests whose expected values are about tmb's
 * own code (its functions, class fields, edges and schema constants) measure it there, never this
 * repo's own code.
 */
export const PINNED_TMB_SOURCE: PinnedRepo = {
  name: "tmb-source",
  url: "https://github.com/trustmybot/tmb.git",
  commit: "2ac0641a19632365305ac150ed3033a807f06ebe",
  env: "CODE_GRAPH_PINNED_TMB_SOURCE",
};

export const PINNED_HONO: PinnedRepo = {
  name: "hono",
  url: "https://github.com/honojs/hono.git",
  commit: "75ff8e3ea18485589816881c6278bc9783e56602",
  env: "CODE_GRAPH_PINNED_HONO",
};

export const PINNED_FLASK: PinnedRepo = {
  name: "flask",
  url: "https://github.com/pallets/flask.git",
  commit: "49943b5a94413a530761350f04e896f76e8d620e",
  env: "CODE_GRAPH_PINNED_FLASK",
};

export const PINNED_DATASETTE: PinnedRepo = {
  name: "datasette",
  url: "https://github.com/simonw/datasette.git",
  commit: "b91f2668004b3c115a8672474739a88f08945605",
  env: "CODE_GRAPH_PINNED_DATASETTE",
};

export const PINNED_REQUESTS: PinnedRepo = {
  name: "requests",
  url: "https://github.com/psf/requests.git",
  commit: "6e83187b8feb273ed4c6cdab5efd8d54901dfab3",
  env: "CODE_GRAPH_PINNED_REQUESTS",
};

export const PINNED_RICH: PinnedRepo = {
  name: "rich",
  url: "https://github.com/Textualize/rich.git",
  commit: "6ac483cbea39cab124dfd3483bba70ffafb71050",
  env: "CODE_GRAPH_PINNED_RICH",
};

export const PINNED_HTTPX: PinnedRepo = {
  name: "httpx",
  url: "https://github.com/encode/httpx.git",
  commit: "c894c553dbbc6ecc25843d9ea8159a1e826f01d3",
  env: "CODE_GRAPH_PINNED_HTTPX",
};

export const PINNED_GIN: PinnedRepo = {
  name: "gin",
  url: "https://github.com/gin-gonic/gin.git",
  commit: "73726dc606796a025971fe451f0aa6f1b9b847f6",
  env: "CODE_GRAPH_PINNED_GIN",
};

export const PINNED_JSOUP: PinnedRepo = {
  name: "jsoup",
  url: "https://github.com/jhy/jsoup.git",
  commit: "d90d57521d931db7bf7ee464a4c0a1a9293db088",
  env: "CODE_GRAPH_PINNED_JSOUP",
};

export const PINNED_RIPGREP: PinnedRepo = {
  name: "ripgrep",
  url: "https://github.com/BurntSushi/ripgrep.git",
  commit: "669cb4c755db20b26c3af3d923c042ae224c7496",
  env: "CODE_GRAPH_PINNED_RIPGREP",
};

export const PINNED_LIBUV: PinnedRepo = {
  name: "libuv",
  url: "https://github.com/libuv/libuv.git",
  commit: "840404ce8ba7cc0204be52389a6cfff9f2c90fb6",
  env: "CODE_GRAPH_PINNED_LIBUV",
};

export const PINNED_LEVELDB: PinnedRepo = {
  name: "leveldb",
  url: "https://github.com/google/leveldb.git",
  commit: "29465588d3dfdc80fba5e198037582b8fdb5dd60",
  env: "CODE_GRAPH_PINNED_LEVELDB",
};

/** Every pinned repo, by name. */
export const PINNED: Readonly<Record<string, PinnedRepo>> = Object.fromEntries([PINNED_TMB, PINNED_TMB_SOURCE, PINNED_HONO, PINNED_FLASK, PINNED_DATASETTE, PINNED_REQUESTS, PINNED_RICH, PINNED_HTTPX, PINNED_GIN, PINNED_JSOUP, PINNED_RIPGREP, PINNED_LIBUV, PINNED_LEVELDB].map((r) => [r.name, r]));

/** Where a test looks for the repo: its variable, else the cache folder. */
export function pinnedFolder(repo: PinnedRepo): string {
  const fromEnv = process.env[repo.env]?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(homedir(), ".cache", "code-graph", "pinned", `${repo.name}-${repo.commit.slice(0, 7)}`);
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 300_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/**
 * The repo's folder when it holds the pinned commit, else why a test cannot run on it: the cache
 * folder missing is a skip; a folder the variable names missing, or one at another commit, is an
 * error.
 */
export function pinnedRepo(repo: PinnedRepo): { folder: string } | { skip: string } | { error: string } {
  const folder = pinnedFolder(repo);
  const how = `run \`bun tests/lib/pinned-repo.ts ${repo.name}\` (or \`bun run fetch\`) to fetch it, or set ${repo.env} to a checkout of ${repo.url} at ${repo.commit.slice(0, 7)}`;
  if (!existsSync(folder)) {
    // Named on purpose, as CI does: a missing copy is then an error, never a quiet skip.
    if (process.env[repo.env]?.trim()) return { error: `${repo.env} names ${folder}, which does not exist; ${how}` };
    return { skip: `no copy of ${repo.name} at ${folder}; ${how}` };
  }
  const head = git(folder, ["rev-parse", "HEAD"]);
  if (!head.ok) return { error: `${folder} is not a git checkout (${head.out}); ${how}` };
  if (head.out !== repo.commit) return { error: `${folder} is at ${head.out.slice(0, 7)}, not the pinned ${repo.commit.slice(0, 7)}; ${how}` };
  return { folder };
}

/** Fetches the pinned commit alone into the folder and checks it out. */
export function fetchPinned(repo: PinnedRepo, folder = pinnedFolder(repo)): void {
  mkdirSync(folder, { recursive: true });
  const steps: string[][] = [
    ["init", "--quiet"],
    ["fetch", "--quiet", "--depth", "1", repo.url, repo.commit],
    ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "FETCH_HEAD"],
  ];
  if (git(folder, ["rev-parse", "HEAD"]).out === repo.commit) return;
  for (const args of steps) {
    const r = git(folder, args);
    if (!r.ok) throw new Error(`git ${args.join(" ")} failed in ${folder}: ${r.out}`);
  }
}

/** tmb's folder at the commit the code graph was copied from, else why a test cannot run on it. */
export const pinnedTmbSource = (): ReturnType<typeof pinnedRepo> => pinnedRepo(PINNED_TMB_SOURCE);

/** Where the tests look for hono. */
export const pinnedHonoFolder = (): string => pinnedFolder(PINNED_HONO);
/** hono's folder when it holds the pinned commit, else why a test cannot run on it. */
export const pinnedHono = (): ReturnType<typeof pinnedRepo> => pinnedRepo(PINNED_HONO);
/** Fetches hono at the pinned commit. */
export const fetchPinnedHono = (folder = pinnedHonoFolder()): void => fetchPinned(PINNED_HONO, folder);

if (import.meta.main) {
  const [first, second] = process.argv.slice(2);
  // A first argument that names a pinned repo picks it; else it is hono's folder, as CI passes it.
  const named = first === undefined ? undefined : PINNED[first];
  const repo = named ?? PINNED_HONO;
  const given = named === undefined ? first : second;
  const folder = given ? path.resolve(given) : pinnedFolder(repo);
  fetchPinned(repo, folder);
  console.log(`${repo.name} ${repo.commit.slice(0, 7)} is in ${folder}`);
}
