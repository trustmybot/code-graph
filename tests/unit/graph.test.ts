// The code graph: built from git at the base branch, parsed per language, references resolved
// only on proof, concepts kept and marked broken, a task's commit laid on top, and every read
// bringing the graph forward first. Runs against real git repositories.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, openGraphDb } from "../../src/database/db.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { countMisses, find, lookupSymbol, projectMap, scope } from "../../src/lookups.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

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






// trustmybot/tmb#182: in agile mode tasks are cut from the feature branch's tip, so the graph
// reads that tip for the planner's scope and the reviewer's lookups.
