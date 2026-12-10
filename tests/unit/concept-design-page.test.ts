// A concept may name its design page: a doc of the repo, as its path with an optional #heading
// matched as GitHub links to a Markdown heading (trustmybot/tmb#471). The page must be on the base
// branch to be written, each index of the base branch re-checks it with the anchors, and a graph
// of the schema before keeps its concepts, each with no page. Runs against real git repositories.
// Ported from tmb's handler tests to the package's own upsertConcept and getConcept.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Concept, getConcept, GRAPH_SCHEMA_VERSION, listConcepts, openGraphDb, parseAnchor, upsertConcept } from "../../src/index.ts";
import { indexProject, openProjectStore, openView, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };

let project: string;
let store: Store;

function commit(files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(project, file);
    if (text === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "change");
}

const DESIGN = "# Checkout\n\nHow an order is paid.\n\n## Order of steps\n\nThe order is charged before it is saved.\n";

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-design-page-")));
  git(project, "init", "-q", "-b", "main");
  commit({
    ".gitignore": ".code-graph/\n",
    "src/checkout.ts": "export function chargeCard(): void {}\nexport function saveOrder(): void {}\n",
    "docs/design/checkout.md": DESIGN,
  });
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

const concept = (name: string, designPage?: string, anchors = ["src/checkout.ts#chargeCard", "src/checkout.ts#saveOrder"]) => ({
  name,
  kind: "flow" as const,
  body: "An order is charged, then saved.",
  anchors: anchors.map(parseAnchor),
  ...(designPage === undefined ? {} : { designPage }),
});

/** Writes a concept on the graph brought forward to the base branch, checked at its commit. */
async function write(input: ReturnType<typeof concept>) {
  const view = await openView(project, store);
  try {
    return upsertConcept(view.db, PLANNER, input, { repoDir: project, commit: view.freshness.commit });
  } finally {
    view.db.close();
  }
}

/** Reads a concept, or every concept, from the graph brought forward to the base branch. */
async function read(name: string): Promise<Concept>;
async function read(): Promise<Concept[]>;
async function read(name?: string): Promise<Concept | Concept[]> {
  const view = await openView(project, store);
  try {
    return name === undefined ? listConcepts(view.db) : getConcept(view.db, name)!;
  } finally {
    view.db.close();
  }
}

describe("writing a concept with a design page", () => {
  test("a page on the base branch, with or without a #heading, is stored and read back", async () => {
    const whole = await write(concept("Checkout", "docs/design/checkout.md"));
    expect(whole.concept).toMatchObject({ name: "Checkout", status: "verified", designPage: "docs/design/checkout.md" });
    const headed = await write(concept("Checkout steps", "./docs/design/checkout.md#Order-of-steps"));
    expect(headed.concept).toMatchObject({ status: "verified", designPage: "docs/design/checkout.md#order-of-steps" });

    expect((await read("Checkout")).designPage).toBe("docs/design/checkout.md");
    expect((await read("Checkout steps")).designPage).toBe("docs/design/checkout.md#order-of-steps");
  });

  test("a concept with no page reads back with none", async () => {
    await write(concept("Checkout"));
    expect((await read("Checkout")).designPage).toBeNull();
  });

  test("rewriting a concept without its page drops the page", async () => {
    await write(concept("Checkout", "docs/design/checkout.md"));
    await write(concept("Checkout"));
    expect((await read("Checkout")).designPage).toBeNull();
  });

  test("a page that is not on the base branch is refused, naming the missing file", async () => {
    const result = await write(concept("Checkout", "docs/design/payments.md"));
    expect(result.concept).toBeNull();
    expect(result.pageGone).toContain("no file docs/design/payments.md");
    expect(await read()).toEqual([]);
  });

  test("a page only in the working folder is refused: the page is read from git", async () => {
    mkdirSync(path.join(project, "docs/design"), { recursive: true });
    writeFileSync(path.join(project, "docs/design/draft.md"), "# Draft\n");
    const result = await write(concept("Checkout", "docs/design/draft.md"));
    expect(result.pageGone).toContain("no file docs/design/draft.md");
  });

  test("a heading the page does not have is refused, naming the missing heading", async () => {
    const result = await write(concept("Checkout", "docs/design/checkout.md#refunds"));
    expect(result.concept).toBeNull();
    expect(result.pageGone).toContain("no heading #refunds in docs/design/checkout.md");
  });

  test("a missing anchor and a missing page are both named", async () => {
    const result = await write(concept("Checkout", "docs/design/gone.md", ["src/checkout.ts#refund"]));
    expect(result.missing).toContain("src/checkout.ts#refund");
    expect(result.pageGone).toContain("no file docs/design/gone.md");
  });
});

describe("each index of the base branch re-checks the page", () => {
  test("a reworded heading marks the concept broken and names the design page as the cause", async () => {
    await write(concept("Checkout", "docs/design/checkout.md#order-of-steps"));
    await write(concept("No page"));
    commit({ "docs/design/checkout.md": DESIGN.replace("## Order of steps", "## Steps in order") });

    const broken = await read("Checkout");
    expect(broken.status).toBe("broken");
    expect(broken.statusReason).toContain("design page");
    expect(broken.statusReason).toContain("no heading #order-of-steps in docs/design/checkout.md");
    expect(broken.anchors.every((a) => a.present)).toBe(true);
    expect(broken.designPage).toBe("docs/design/checkout.md#order-of-steps");
    expect(await read("No page")).toMatchObject({ status: "verified", statusReason: null });
  });

  test("a removed page marks the concept broken, a rebuild keeps it so, and rewriting the concept mends it", async () => {
    await write(concept("Checkout", "docs/design/checkout.md"));
    commit({ "docs/design/checkout.md": null, "docs/design/flow.md": DESIGN });

    const broken = await read("Checkout");
    expect(broken.status).toBe("broken");
    expect(broken.statusReason).toContain("design page gone at");
    expect(broken.statusReason).toContain("no file docs/design/checkout.md");

    await indexProject(project, store, { rebuild: true });
    expect(await read("Checkout")).toMatchObject({ status: "broken", designPage: "docs/design/checkout.md" });

    const mended = await write(concept("Checkout", "docs/design/flow.md"));
    expect(mended.concept).toMatchObject({ status: "verified", designPage: "docs/design/flow.md" });
  });

  test("a page that stays is still verified at the next index", async () => {
    await write(concept("Checkout", "docs/design/checkout.md#order-of-steps"));
    commit({ "src/other.ts": "export const x = 1;\n" });
    expect(await read("Checkout")).toMatchObject({ status: "verified", statusReason: null });
  });
});

describe("schema 17: a concept's design page", () => {
  test("a graph of the schema before opens and keeps its concepts, each with no page", async () => {
    await write(concept("Checkout"));
    const before = openGraphDb(project, null);
    before.run("ALTER TABLE concepts DROP COLUMN design_page");
    before.run("PRAGMA user_version = 16");
    before.close();

    const db = openGraphDb(project, null);
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(db.query("SELECT name, design_page FROM concepts").all()).toEqual([{ name: "Checkout", design_page: null }]);
    } finally {
      db.close();
    }
    expect(await read("Checkout")).toMatchObject({ status: "verified", designPage: null });
  });
});
