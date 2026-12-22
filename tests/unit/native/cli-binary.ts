// The standalone code-graph binary of rust/cli (docs/RUST_MIGRATION.md, "Step 1: the read side"),
// and the repos its parity tests run it on: one graph with areas,
// concepts and a language it does not read, one with neither areas nor concepts, one repo with no
// graph and one whose graph is behind HEAD. Every graph is built by the binary's own `index`.
import { expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cliBinaryIsStale, cliBinaryPath } from "../../../scripts/build-native.ts";
import { type Actor, openGraphDb, parseAnchor, upsertArea, upsertConcept } from "../../../src/index.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../../lib/project.ts";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

/** Builds the binary when it is missing or older than its Rust sources: `bun test` runs before the build at a task's close. */
export function ensureCliBinary(): string {
  if (cliBinaryIsStale()) {
    const build = Bun.spawnSync(["bun", path.join(ROOT, "scripts", "build-native.ts"), "cli"], { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
    if (build.exitCode !== 0) throw new Error(`bun run build:cli failed with exit code ${build.exitCode}`);
  }
  return cliBinaryPath();
}

const HUMAN: Actor = { kind: "human" };
const lines = (...l: string[]) => [...l, ""].join("\n");
/** More unused functions than one page of `dead` lists, so its JSON answer passes the tool answer cap. */
const UNUSED = 260;

const SHOP: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "src/shop.ts": lines("export function total(prices: number[]): number {", "  return prices.reduce((a, b) => a + b, 0) + tax(prices.length);", "}", "", "export function tax(items: number): number {", "  return items * 2;", "}"),
  "src/cart.ts": lines('import { total } from "./shop.ts";', "", "export function checkout(): number {", "  return total([1, 2]) + helper.spin();", "}"),
  "src/handlers/a.ts": lines("export function handle(): number { return 1; }"),
  "src/handlers/b.ts": lines("export function handle(): number { return 2; }"),
  "tests/shop.test.ts": lines('import { tax } from "../src/shop.ts";', "", "export function taxTest(): number {", "  return tax(1);", "}"),
  "src/many.ts": lines(...Array.from({ length: UNUSED }, (_, i) => `export function unusedHelperWithAFairlyLongName${String(i).padStart(3, "0")}(): number { return ${i}; }`)),
  "scripts/tool.rb": lines("def tool", "  1", "end"),
  "README.md": "# shop\n\nA small shop.\n",
};

/** The repos of the parity tests. */
export type Repos = {
  /** A graph with areas, a concept and a file in a language it does not read. */
  shop: string;
  /** A graph with no area of its own and no concept. */
  plain: string;
  /** A git repo with no graph. */
  bare: string;
  /** A graph one commit behind HEAD. */
  behind: string;
  remove(): void;
};

/** Indexes the repo with the code-graph binary, name-based, so no language tool runs. */
export async function index(repo: string): Promise<void> {
  const done = Bun.spawnSync([ensureCliBinary(), "index", "--strategy", "name-based"], { cwd: repo, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  expect(done.stderr.toString()).toBe("");
  expect(done.exitCode).toBe(0);
}

/** The length of each repo's path: past that of a repo in macOS's own temp folder. */
const REPO_PATH_LENGTH = 110;
/** How many characters mkdtemp adds to a name. */
const RANDOM_CHARS = 6;

/**
 * A new folder whose path has the same length whatever the temp folder is: an answer names the repo,
 * so where a long one is cut, and with it the frozen answer, would follow the temp folder's length.
 */
function tempRepo(name: string): string {
  const start = path.join(realpathSync(tmpdir()), `code-graph-cli-parity-${name}-`);
  return mkdtempSync(start.padEnd(REPO_PATH_LENGTH - RANDOM_CHARS, "-"));
}

/** One commit time for every commit of the repos, so the four repos' first commits are one commit on every run, and answers frozen from them (frozen-repos.ts) never depend on whether two commits fell in one second. */
const COMMIT_DATE = "2026-01-01T00:00:00Z";

/** Builds the four repos and their graphs. */
export async function makeRepos(): Promise<Repos> {
  const saved = { author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE };
  process.env.GIT_AUTHOR_DATE = COMMIT_DATE;
  process.env.GIT_COMMITTER_DATE = COMMIT_DATE;
  try {
    return await makeReposAtOneDate();
  } finally {
    for (const [key, value] of [["GIT_AUTHOR_DATE", saved.author], ["GIT_COMMITTER_DATE", saved.committer]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function makeReposAtOneDate(): Promise<Repos> {
  const shop = tempRepo("shop");
  const commit = gitRepo(shop, SHOP);
  await index(shop);
  const db = openGraphDb(shop);
  try {
    const billing = upsertArea(db, HUMAN, { name: "billing", purpose: "Prices and tax.", include: ["src/shop.ts"], exclude: [] }, commit);
    const cart = upsertArea(db, HUMAN, { name: "cart", purpose: "The cart.", include: ["src/cart.ts"], exclude: [] }, commit);
    for (const result of [billing, cart]) if ("reason" in result) throw new Error(result.reason);
    const concept = upsertConcept(db, HUMAN, { name: "checkout total", kind: "flow", body: "checkout sums the prices and adds tax.", anchors: ["src/cart.ts", "src/shop.ts#total"].map(parseAnchor) }, { repoDir: shop, commit });
    if (concept.concept === null) throw new Error(`concept not written: ${concept.missing.join(", ")}`);
  } finally {
    db.close();
  }
  const plain = tempRepo("plain");
  gitRepo(plain, SHOP);
  await index(plain);
  const bare = tempRepo("bare");
  gitRepo(bare, SHOP);
  const behind = tempRepo("behind");
  gitRepo(behind, SHOP);
  await index(behind);
  commitFiles(behind, { "src/refund.ts": "export function refund(): number {\n  return 0;\n}\n" }, "second");
  return {
    shop,
    plain,
    bare,
    behind,
    remove() {
      for (const dir of [shop, plain, bare, behind]) rmSync(dir, { recursive: true, force: true });
    },
  };
}
