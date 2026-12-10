// Areas: the logical parts of a project (trustmybot/tmb#146). "tests" is there from the start,
// the planner writes the others by path patterns, cards name a file's areas, search and scope
// keep to an area or leave one out, and a rebuild keeps the areas and re-checks each one.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { areasOf, globMatcher, TESTS_AREA } from "../../src/knowledge/areas.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "claude-code" } as Actor;
const WORKER: Actor = { kind: "agent", role: "worker", host: "claude-code" } as Actor;

let project: string;
let store: Store;
const context = () => ({ projectDir: project });

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

function commit(message: string): void {
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", message);
}

const FIXTURE: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/billing/invoice.ts": "export function invoiceTotal(lines: number[]) { return lines.length; }\n",
  "src/billing/refund.ts": 'import { invoiceTotal } from "./invoice";\nexport function refund() { return invoiceTotal([]); }\n',
  "src/login/session.ts": "export function openSession() { return 'invoice'; }\n",
  "src/login/oauth/google.ts": 'import { openSession } from "../session";\nexport function googleLogin() { return openSession(); }\n',
  "src/util/strings.ts": "export function pad(s: string) { return s; }\n",
  "README.md": "# shop\n",
  // The test layouts of TypeScript, Python and Go.
  "src/billing/invoice.test.ts": 'import { invoiceTotal } from "./invoice";\ninvoiceTotal([]);\n',
  "__tests__/login.ts": 'import { openSession } from "../src/login/session";\nopenSession();\n',
  "py/shop/tax.py": "def tax():\n    return 1\n",
  "py/tests/test_tax.py": "from shop.tax import tax\n",
  "py/shop/tax_test.py": "def test_tax():\n    pass\n",
  "go/cart/cart.go": "package cart\n\nfunc Total() int { return 1 }\n",
  "go/cart/cart_test.go": "package cart\n\nfunc TestTotal() {}\n",
};

beforeEach(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-areas-")));
  git(project, "init", "-q", "-b", "main");
  write(FIXTURE);
  commit("first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  await indexProject(project, store, { rebuild: false });
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

describe("areas", () => {

  test("a glob pattern: ** crosses folders, * stays in one, a folder holds its contents", () => {
    expect(globMatcher("src/**/*.ts")("src/a/b/c.ts")).toBe(true);
    expect(globMatcher("src/**/*.ts")("src/c.ts")).toBe(true);
    expect(globMatcher("src/*.ts")("src/a/c.ts")).toBe(false);
    expect(globMatcher("src/billing")("src/billing/x/y.ts")).toBe(true);
    expect(globMatcher("src/billing")("src/billing-old/y.ts")).toBe(false);
    expect(globMatcher("./src/billing/")("src/billing/y.ts")).toBe(true);
  });
});
