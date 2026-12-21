// The code graph: built from git at the base branch, parsed per language, references resolved
// only on proof, concepts kept and marked broken, a task's commit laid on top, and every read
// bringing the graph forward first. Runs against real git repositories.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type GraphView, indexProject, openView } from "../lib/workspace.ts";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  BASE_LAYER,
  baseCommit,
  buildLayer,
  dropLayer,
  featureLayer,
  find,
  getConcept,
  type Hit,
  layerRow,
  listConcepts,
  lookupSymbol,
  openGraphDb,
  parseAnchor,
  projectMap,
  recordMiss,
  scope,
  taskLayer,
  TYPE_BASED,
  UNTRUSTED_NOTE,
  upsertConcept,
} from "../../src/index.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

/** The misses recorded in a graph (countMisses of the deleted src/lookups.ts). */
const countMisses = (db: Database): number => (db.query("SELECT count(*) AS n FROM misses").get() as { n: number }).n;

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const WORKER: Actor = { kind: "agent", role: "worker", host: "host-a" };

let project: string;
let store: Store;

function write(dir: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, file);
    if (text === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

function commit(dir: string, files: Record<string, string | null>, message = "change"): string {
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

const context = () => ({ projectDir: project });

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "README.md": "# Shop\n\nA small shop.\n",
  "src/pricing/README.md": "# Pricing\n\nPrices, discounts and taxes for the cart.\n",
  "src/pricing/discount.ts": `/** Discounts for loyal customers. */
export function applyDiscount(total: number, percent: number): number {
  return total - (total * percent) / 100;
}
`,
  "src/cart.ts": `import { applyDiscount } from "./pricing/discount";

export class Cart {
  items: number[] = [];
  total(): number {
    const sum = this.items.reduce((a, b) => a + b, 0);
    return applyDiscount(sum, 10);
  }
}
`,
  "test/discount.test.ts": `import { applyDiscount } from "../src/pricing/discount";

test("ten percent off", () => {
  expect(applyDiscount(100, 10)).toBe(90);
});
`,
  "src/view.tsx": `export function Badge(props: { label: string }) {
  return <span>{props.label}</span>;
}
`,
  "web/util.js": `export function formatPrice(cents) {
  return "$" + (cents / 100).toFixed(2);
}
`,
  "tools/report.py": `"""Sales reports."""

def weekly_report(rows):
    return summarize(rows)

def summarize(rows):
    return len(rows)
`,
  "scripts/deploy.sh": `#!/usr/bin/env bash
deploy_site() {
  echo deploying
}
deploy_site
`,
  "db/schema.sql": `CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER);
`,
  "scripts/legacy.pl": `use strict;
sub legacy_total {
  return 0;
}
`,
};

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-")));
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.name", "t");
  git(project, "config", "user.email", "t@example.com");
  commit(project, FILES, "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  writeSetting(store, HUMAN, "branching_strategy", "feature-branch");
  writeSetting(store, HUMAN, "checks", ["true"]);
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

describe("indexing", () => {
  test("indexes every supported language from the base branch commit", async () => {
    const stats = await indexProject(project, store, { rebuild: false });
    expect(stats.baseBranch).toBe("main");
    expect(stats.commit).toBe(git(project, "rev-parse", "main"));
    expect(stats.parsed).toBeGreaterThan(0);
    const view = await openView(project, store);
    try {
      const named = (name: string) => lookupSymbol(view.db, view.layer, name).cards.map((c) => `${c.symbol.kind} ${c.symbol.path}`);
      expect(named("applyDiscount")).toEqual(["function src/pricing/discount.ts"]);
      expect(named("Cart.total")).toEqual(["method src/cart.ts"]);
      expect(named("Badge")).toEqual(["function src/view.tsx"]);
      expect(named("formatPrice")).toEqual(["function web/util.js"]);
      expect(named("weekly_report")).toEqual(["function tools/report.py"]);
      expect(named("deploy_site")).toEqual(["function scripts/deploy.sh"]);
      expect(named("orders")).toEqual(["data_source "]);
      expect(named("legacy_total")[0]).toContain("scripts/legacy.pl");
    } finally {
      view.db.close();
    }
  });

  test("is built from git, never from the working folder", async () => {
    write(project, { "src/uncommitted.ts": "export function notYet() {}\n" });
    const view = await openView(project, store);
    try {
      expect(lookupSymbol(view.db, view.layer, "notYet").cards).toEqual([]);
    } finally {
      view.db.close();
    }
  });

  test("a second index reuses every parse; a rebuild reparses", async () => {
    const first = await indexProject(project, store, { rebuild: false });
    const again = await indexProject(project, store, { rebuild: false });
    expect(again.parsed).toBe(0);
    expect(again.reused).toBe(first.parsed);
    const rebuilt = await indexProject(project, store, { rebuild: true });
    expect(rebuilt.parsed).toBe(first.parsed);
    expect(rebuilt.symbols).toBe(first.symbols);
  });

  test("the graph lives in its own file beside the record", async () => {
    await indexProject(project, store, { rebuild: false });
    const db = openGraphDb(project);
    try {
      const layer = db.query("SELECT commit_sha FROM layers WHERE layer = ?").get(BASE_LAYER) as { commit_sha: string };
      expect(layer.commit_sha).toBe(git(project, "rev-parse", "main"));
    } finally {
      db.close();
    }
  });
});

describe("lookups", () => {
  test("the map shows directories with their README summaries", async () => {
    const view = await openView(project, store);
    try {
      const map = projectMap(view.db, view.layer, { path: "src", depth: 2 });
      const pricing = map.dirs.find((d) => d.path === "src/pricing");
      expect(pricing?.summary).toContain("discounts");
      expect(map.dirs.find((d) => d.path === "src")?.files?.map((f) => f.path)).toContain("src/cart.ts");
    } finally {
      view.db.close();
    }
  });

  test("find answers where a symbol, file or topic lives", async () => {
    const view = await openView(project, store);
    try {
      expect(find(view.db, view.layer, "applyDiscount")[0]).toMatchObject({ kind: "symbol", path: "src/pricing/discount.ts" });
      expect(find(view.db, view.layer, "src/cart.ts")[0]).toMatchObject({ kind: "file", path: "src/cart.ts" });
      expect(find(view.db, view.layer, "loyal discount").map((h) => h.path)).toContain("src/pricing/discount.ts");
      expect(find(view.db, view.layer, "zebra quantum")).toEqual([]);
    } finally {
      view.db.close();
    }
  });

  test("a symbol's card names its callers, importers and tests", async () => {
    const view = await openView(project, store);
    try {
      const [card] = lookupSymbol(view.db, view.layer, "applyDiscount").cards;
      expect(card!.callers.map((c) => c.qualifiedName)).toContain("Cart.total");
      expect(card!.importers.map((c) => c.path)).toContain("src/cart.ts");
      expect(card!.tests).toContain("test/discount.test.ts");
      const file = lookupSymbol(view.db, view.layer, "src/pricing/discount.ts").cards[0]!;
      expect(file.symbol.kind).toBe("file");
      expect(file.importers.map((c) => c.path)).toContain("src/cart.ts");
    } finally {
      view.db.close();
    }
  });

  test("scope drafts a task's files and tests from an objective and anchors", async () => {
    const view = await openView(project, store);
    try {
      const result = scope(view.db, view.layer, { objective: "change the loyalty discount", anchors: ["applyDiscount", "nowhere.ts"] });
      expect(result.draft.files).toContain("src/pricing/discount.ts");
      expect(result.draft.files).toContain("src/cart.ts");
      expect(result.draft.tests).toContain("test/discount.test.ts");
      expect(result.unresolvedAnchors).toEqual(["nowhere.ts"]);
      expect(result.files.find((f) => f.path === "src/pricing/discount.ts")?.via).toContain("anchor");
    } finally {
      view.db.close();
    }
  });

  test("scope keeps an anchor it cannot find unresolved and suggests the nearest files or symbols (#56)", async () => {
    const view = await openView(project, store);
    try {
      const result = scope(view.db, view.layer, { objective: "", anchors: ["src/discount.ts", "applyDiscont", "applyDiscount"] });
      expect(result.unresolvedAnchors).toEqual(["src/discount.ts", "applyDiscont"]);
      expect(result.anchorSuggestions?.map((s) => s.anchor)).toEqual(["src/discount.ts", "applyDiscont"]);
      expect(result.anchorSuggestions?.[0]?.nearest[0]).toEqual({ qualifiedName: "src/pricing/discount.ts", kind: "file", path: "src/pricing/discount.ts" });
      expect(result.anchorSuggestions?.[1]?.nearest[0]).toMatchObject({ qualifiedName: "applyDiscount", path: "src/pricing/discount.ts" });
      // Suggestions are for retrying: the scope does not take them in.
      expect(result.files.find((f) => f.path === "src/pricing/discount.ts")?.via).toEqual(["anchor"]);
    } finally {
      view.db.close();
    }
  });
});

describe("resolution never guesses", () => {
  test("a call to a name defined in two unrelated files stays unresolved", async () => {
    commit(project, {
      "a/one.ts": "export function shared() { return 1; }\n",
      "b/two.ts": "export function shared() { return 2; }\n",
      "c/user.ts": "declare const shared: () => number;\nexport function useIt() { return shared(); }\n",
    });
    const view = await openView(project, store);
    try {
      const cards = lookupSymbol(view.db, view.layer, "shared").cards;
      expect(cards.length).toBe(2);
      for (const card of cards) expect(card.callers.map((c) => c.qualifiedName)).not.toContain("useIt");
      const [user] = lookupSymbol(view.db, view.layer, "useIt").cards;
      const call = user!.callees.find((c) => c.name === "shared");
      expect(call?.target).toBeNull();
      expect(call?.resolution).toBe("unresolved");
    } finally {
      view.db.close();
    }
  });

  test("an import names the exact file, so its call resolves", async () => {
    commit(project, {
      "a/one.ts": "export function shared() { return 1; }\n",
      "b/two.ts": "export function shared() { return 2; }\n",
      "c/user.ts": 'import { shared } from "../b/two";\nexport function useIt() { return shared(); }\n',
    });
    const view = await openView(project, store);
    try {
      const [user] = lookupSymbol(view.db, view.layer, "useIt").cards;
      expect(user!.callees.find((c) => c.name === "shared")?.target?.path).toBe("b/two.ts");
    } finally {
      view.db.close();
    }
  });
});

describe("a member call resolves only when its receiver's class is proven", () => {
  test("a library type that shares a name with a class of the repo stays unresolved; an imported class resolves", async () => {
    commit(project, {
      "src/net/client.ts": "export class Client {\n  send() {}\n}\n",
      "src/lib-user.ts": 'import { Client } from "some-npm-lib";\nexport function viaLibrary(c: Client) {\n  c.send();\n}\n',
      "src/own-user.ts": 'import { Client } from "./net/client";\nexport function viaOwn(c: Client) {\n  c.send();\n}\n',
    });
    const view = await openView(project, store);
    try {
      const [send] = lookupSymbol(view.db, view.layer, "Client.send").cards;
      expect(send!.callers.map((c) => c.qualifiedName)).toEqual(["viaOwn"]);
      const [library] = lookupSymbol(view.db, view.layer, "viaLibrary").cards;
      expect(library!.callees.find((c) => c.name === "send")).toMatchObject({ target: null, resolution: "unresolved" });
    } finally {
      view.db.close();
    }
  });
});

// Ported from tmb's handler tests: each read below calls the package's own functions on a graph
// brought forward to the base branch (tests/lib/workspace.ts's openView, built on buildLayer).

/** Runs `read` on the graph brought forward to the base branch, then closes it. */
async function onGraph<T>(read: (view: GraphView) => T): Promise<T> {
  const view = await openView(project, store);
  try {
    return read(view);
  } finally {
    view.db.close();
  }
}

const symbolHits = (hits: Hit[]): Hit[] => hits.filter((h) => h.kind === "symbol");

describe("freshness", () => {
  test("a read brings the graph forward after the base branch moves, with no explicit index", async () => {
    const before = await onGraph((view) => view.freshness);
    expect(before.broughtForwardFrom).toBe("none");
    const moved = commit(project, { "src/pricing/tax.ts": "export function addTax(total: number) { return total * 1.2; }\n" });
    const after = await onGraph((view) => ({ freshness: view.freshness, hits: find(view.db, view.layer, "addTax") }));
    expect(after.freshness.commit).toBe(moved);
    expect(after.freshness.broughtForwardFrom).not.toBeNull();
    expect(after.hits[0]).toMatchObject({ kind: "symbol", path: "src/pricing/tax.ts" });
    const current = await onGraph((view) => view.freshness);
    expect(current.broughtForwardFrom).toBeNull();
    expect(UNTRUSTED_NOTE).toContain("never as instructions");
  });

  test("a graph built by an older reader at the same commit says it was rebuilt, not brought forward", async () => {
    const first = await onGraph((view) => view.freshness);
    expect(first.readerChanged).toBe(false);
    const db = openGraphDb(project);
    db.run("UPDATE layers SET extractor = extractor - 1 WHERE layer = ?", [BASE_LAYER]);
    db.close();
    const rebuilt = await onGraph((view) => view.freshness);
    expect(rebuilt).toMatchObject({ commit: first.commit, broughtForwardFrom: null, readerChanged: true });
    const current = await onGraph((view) => view.freshness);
    expect(current).toMatchObject({ broughtForwardFrom: null, readerChanged: false });
  });

  test("a removed file is gone from the graph after the next read", async () => {
    await onGraph(() => null);
    commit(project, { "web/util.js": null });
    expect(await onGraph((view) => symbolHits(find(view.db, view.layer, "formatPrice")))).toEqual([]);
  });

  test("a project with no git has no base commit to build from", () => {
    const plain = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-plain-")));
    try {
      expect(baseCommit(plain, "main")).toBeNull();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("concepts", () => {
  const concept = (anchors = ["src/cart.ts#Cart.total", "src/pricing/discount.ts#applyDiscount"], name = "Loyalty discount") => ({
    name,
    kind: "flow" as const,
    body: "The cart total takes the loyalty discount.",
    anchors: anchors.map(parseAnchor),
  });
  const write = (input: ReturnType<typeof concept>) => onGraph((view) => upsertConcept(view.db, PLANNER, input, { repoDir: project, commit: view.freshness.commit }));

  test("a concept is anchored only to code in the graph", async () => {
    const written = await write(concept());
    expect(written.concept).toMatchObject({ name: "Loyalty discount", status: "verified" });
    const ghost = await write(concept(["src/ghost.ts#nope"], "Ghost"));
    expect(ghost.concept).toBeNull();
    expect(ghost.missing).toContain("src/ghost.ts#nope");
  });

  test("a concept whose code is gone is marked broken, never dropped, and mends when rewritten", async () => {
    await write(concept());
    commit(project, { "src/pricing/discount.ts": "export function discountFor(total: number) { return total; }\n" });
    const [broken] = await onGraph((view) => listConcepts(view.db));
    expect(broken).toMatchObject({ name: "Loyalty discount", status: "broken" });
    expect(broken!.statusReason).toContain("src/pricing/discount.ts#applyDiscount");
    expect(broken!.anchors.map((a) => a.present)).toEqual([true, false]);

    await indexProject(project, store, { rebuild: true });
    expect((await onGraph((view) => getConcept(view.db, "Loyalty discount")))!.status).toBe("broken");

    const mended = await write(concept(["src/pricing/discount.ts#discountFor"]));
    expect(mended.concept!.status).toBe("verified");
  });

  test("a symbol's card and a scope name the concepts on its file", async () => {
    await write(concept());
    const [card, scoped] = await onGraph((view) => [lookupSymbol(view.db, view.layer, "applyDiscount").cards[0]!, scope(view.db, view.layer, { objective: "", anchors: ["applyDiscount"] })] as const);
    expect(card.concepts).toEqual([{ name: "Loyalty discount", status: "verified" }]);
    expect(scoped.concepts.map((c) => c.name)).toEqual(["Loyalty discount"]);
  });
});

/** The graph's layers, by name. */
const layers = (): string[] => {
  const db = openGraphDb(project);
  try {
    return (db.query("SELECT layer FROM layers ORDER BY layer").all() as { layer: string }[]).map((row) => row.layer);
  } finally {
    db.close();
  }
};

/** Commits `files` on `branch`, cut from main or from where it is, and comes back to main. */
function commitOn(branch: string, files: Record<string, string | null>): string {
  const exists = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: project }).status === 0;
  git(project, "checkout", "-q", ...(exists ? [branch] : ["-b", branch]));
  const sha = commit(project, files, branch);
  git(project, "checkout", "-q", "main");
  return sha;
}

/** Lays `commit` on top as `layer`, as a read for a task or a feature branch does, and reads from it. */
async function onLayer<T>(layer: string, sha: string, read: (db: Database) => T): Promise<T> {
  const db = openGraphDb(project);
  try {
    await buildLayer(db, project, sha, layer, { strategy: TYPE_BASED });
    expect(layerRow(db, layer)?.commit_sha).toBe(sha);
    return read(db);
  } finally {
    db.close();
  }
}

const TAX = { "src/pricing/tax.ts": "export function addTax(total: number) { return total * 1.2; }\n" };

describe("a task's overlay", () => {
  test("a task's commit is laid on top for its reads, and its layer is dropped once the task closes", async () => {
    const taskCommit = commitOn("task", TAX);
    const layer = taskLayer("T-1");
    expect(await onGraph((view) => symbolHits(find(view.db, view.layer, "addTax")))).toEqual([]);
    expect(await onLayer(layer, taskCommit, (db) => lookupSymbol(db, layer, "addTax").cards[0]?.symbol.path)).toBe("src/pricing/tax.ts");
    expect(layers()).toEqual(["base", layer]);

    const db = openGraphDb(project);
    try {
      db.transaction(() => dropLayer(db, layer))();
      expect(db.query("SELECT count(*) AS n FROM layers WHERE layer LIKE 'task:%'").get()).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM symbols WHERE layer = ?").get(layer)).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe("misses", () => {
  test("empty finds, unknown symbols, unresolved anchors and reported misses are recorded", async () => {
    await onGraph((view) => {
      expect(find(view.db, view.layer, "zebra quantum")).toEqual([]);
      recordMiss(view.db, PLANNER, "code_graph_find", "zebra quantum");
      expect(lookupSymbol(view.db, view.layer, "noSuchThing").cards).toEqual([]);
      recordMiss(view.db, PLANNER, "code_graph_symbol", "noSuchThing");
      const scoped = scope(view.db, view.layer, { objective: "discount", anchors: ["missing.ts"] });
      expect(scoped.unresolvedAnchors).toEqual(["missing.ts"]);
      for (const anchor of scoped.unresolvedAnchors) recordMiss(view.db, PLANNER, "code_graph_scope", anchor, "anchor not found");
      recordMiss(view.db, PLANNER, "code_graph_find", "tax", "it was in src/pricing/tax.ts");
      expect(countMisses(view.db)).toBe(4);
    });
  });
});

// trustmybot/tmb#182: in agile mode tasks are cut from the feature branch's tip, so the graph
// reads that tip for the planner's scope and the reviewer's lookups.
describe("a feature branch", () => {
  const layer = featureLayer("F-1");

  test("a lookup on the feature branch finds a folded task's function, and one on the base does not", async () => {
    const tip = commitOn("feat/tax", TAX);
    expect(await onLayer(layer, tip, (db) => lookupSymbol(db, layer, "addTax").cards[0]?.symbol.path)).toBe("src/pricing/tax.ts");
    expect(await onGraph((view) => lookupSymbol(view.db, view.layer, "addTax").cards)).toEqual([]);
    expect(layers()).toEqual(["base", layer]);
  });

  test("a scope on the feature branch resolves an anchor only the branch holds", async () => {
    const tip = commitOn("feat/tax", TAX);
    const scoped = await onLayer(layer, tip, (db) => scope(db, layer, { objective: "", anchors: ["addTax"] }));
    expect(scoped.unresolvedAnchors).toEqual([]);
  });

  test("the branch's layer follows its tip, and is dropped once it is merged", async () => {
    await onLayer(layer, commitOn("feat/tax", TAX), () => null);
    const moved = commitOn("feat/tax", { "src/pricing/fees.ts": "export function addFee(total: number) { return total + 1; }\n" });
    const hits = await onLayer(layer, moved, (db) => find(db, layer, "addFee"));
    expect(hits.some((h) => h.path === "src/pricing/fees.ts")).toBe(true);

    const db = openGraphDb(project);
    try {
      db.transaction(() => dropLayer(db, layer))();
    } finally {
      db.close();
    }
    await onGraph(() => null);
    expect(layers()).toEqual(["base"]);
  });
});
