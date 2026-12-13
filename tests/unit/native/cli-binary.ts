// The standalone code-graph binary of rust/cli (docs/RUST_MIGRATION.md, "Step 1: the read side"),
// and the repos its parity tests run it and the TypeScript command line on: one graph with areas,
// concepts and a language it does not read, one with neither areas nor concepts, one repo with no
// graph and one whose graph is behind HEAD. Every graph is built by today's TypeScript indexer.
import { expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cliBinaryIsStale, cliBinaryPath } from "../../../scripts/build-native.ts";
import type { Actor } from "../../../src/actor.ts";
import { runCli } from "../../../src/cli/run.ts";
import { openGraphDb, parseAnchor, upsertArea, upsertConcept } from "../../../src/index.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../../lib/project.ts";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

/** The TypeScript command line the binary is compared with. */
export const TS_MAIN = path.join(ROOT, "src", "cli", "main.ts");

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

async function index(repo: string): Promise<void> {
  const err: string[] = [];
  const code = await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo });
  expect(err.join("\n")).toBe("");
  expect(code).toBe(0);
}

function tempRepo(name: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), `code-graph-cli-parity-${name}-`)));
}

/** Builds the four repos and their graphs. */
export async function makeRepos(): Promise<Repos> {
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
