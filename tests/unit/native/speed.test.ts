// The speed probe of the Rust read side (docs/RUST_MIGRATION.md, the benchmark gate): a fixed mix of
// lookups, find, lookupSymbol, scope and impact, runs ROUNDS times on one graph from the addon, which
// keeps graph.db open across calls, after WARM_UP rounds that are not counted. The mix's answers are
// those the deleted TypeScript lookups answered, frozen in tests/fixtures/expected/unit/native/speed.json
// (tests/lib/frozen.ts), so the probe never times a different answer. The TypeScript side's time was
// frozen too, on the machine that froze it; a time from another machine is no fair bound, so Rust's time
// is logged beside it and not asserted against it. Runs against a real git repository.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER } from "../../../src/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { findNative, impactNative, lookupSymbolNative, scopeNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const frozen = frozenAnswers(import.meta.path);
/** How many times each side runs the mix. */
const ROUNDS = 200;
/** Rounds each side runs before its timed ones. */
const WARM_UP = 10;
/** Modules in a chain of calls, each calling into the one before it. */
const MODULES = 30;
/** Functions per module. */
const FUNCTIONS = 6;

const lines = (...l: string[]) => [...l, ""].join("\n");
const pad = (i: number) => String(i).padStart(2, "0");
const fn = (module: number, i: number) => `step${pad(module)}_${i}`;

/** A project of MODULES modules whose functions call into the module before, with a test per module. */
function fixtureFiles(): Record<string, string> {
  const files: Record<string, string> = {
    ".gitignore": ".code-graph/\nnode_modules/\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true } }),
  };
  for (let m = 0; m < MODULES; m++) {
    const imports = m === 0 ? [] : [`import { ${Array.from({ length: FUNCTIONS }, (_, i) => fn(m - 1, i)).join(", ")} } from "./mod${pad(m - 1)}";`];
    const bodies = Array.from({ length: FUNCTIONS }, (_, i) => {
      const calls = m === 0 ? "1" : `${fn(m - 1, i)}() + ${fn(m - 1, (i + 1) % FUNCTIONS)}()`;
      return `/** Step ${i} of module ${m}: adds up the prices of the steps before it. */\nexport function ${fn(m, i)}(): number { return ${calls}; }`;
    });
    files[`src/mod${pad(m)}.ts`] = lines(...imports, ...bodies);
    files[`tests/mod${pad(m)}.test.ts`] = lines(`import { ${fn(m, 0)} } from "../src/mod${pad(m)}";`, `${fn(m, 0)}();`);
  }
  return files;
}

/** One round of the mix, on one side: its four lookups' answers. */
type Mix = { find: unknown; symbol: unknown; scope: unknown; impact: unknown };

const SCOPE_INPUT = { objective: "add up the prices of the steps", anchors: [`src/mod${pad(MODULES - 1)}.ts`, fn(MODULES / 2, 0)] };

function nativeMix(dbFile: string): Mix {
  return {
    find: findNative(dbFile, BASE_LAYER, "prices step", 10),
    symbol: lookupSymbolNative(dbFile, BASE_LAYER, fn(MODULES / 2, 1)),
    scope: scopeNative(dbFile, BASE_LAYER, SCOPE_INPUT),
    impact: impactNative(dbFile, BASE_LAYER, fn(MODULES - 5, 2)),
  };
}

/** Milliseconds `run` takes for ROUNDS rounds, after WARM_UP rounds that are not counted. */
function timed(run: () => void): number {
  for (let i = 0; i < WARM_UP; i++) run();
  const start = performance.now();
  for (let i = 0; i < ROUNDS; i++) run();
  return performance.now() - start;
}

let project: string;
let store: Store;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-speed-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(fixtureFiles())) {
    const full = path.join(project, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fixture");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  writeSetting(store, HUMAN, "branching_strategy", "feature-branch");
  writeSetting(store, HUMAN, "checks", ["true"]);
  await indexProject(project, store, { rebuild: false });
  dbFile = graphDbPath(project);
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

test(`the Rust read side answers the frozen mix and is timed on ${ROUNDS} rounds of find, symbol, scope and impact`, () => {
  const answer = frozen.expect("the mix", nativeMix(dbFile));
  // The mix finds something in each lookup, so the probe is not timed on an empty answer.
  expect((answer.find as unknown[]).length).toBeGreaterThan(0);
  expect((answer.symbol as { cards: unknown[] }).cards.length).toBe(1);
  expect((answer.scope as { files: unknown[] }).files.length).toBeGreaterThan(0);
  expect((answer.impact as { callers: unknown[] }).callers.length).toBeGreaterThan(0);

  const typeScriptMs = frozen.value<number>("the TypeScript side's ms");
  const rustMs = timed(() => nativeMix(dbFile));
  console.log(`speed probe, ${ROUNDS} rounds of find, symbol, scope and impact: Rust ${rustMs.toFixed(1)} ms; the TypeScript side took ${typeScriptMs.toFixed(1)} ms when frozen`);
  expect(rustMs).toBeGreaterThan(0);
});

