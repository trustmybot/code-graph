// Areas: the logical parts of a project (trustmybot/tmb#146). "tests" is there from the start,
// the planner writes the others by path patterns, cards name a file's areas, search and scope
// keep to an area or leave one out, and a rebuild keeps the areas and re-checks each one.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { areasOf, globMatcher, TESTS_AREA } from "../../src/knowledge/areas.ts";
import { type GraphView, indexProject, openView } from "../lib/workspace.ts";
import { type Area, areaFilter, type AreaFilters, find, listAreas, lookupSymbol, removeArea, scope, symbolAreaFilter, UnknownAreaError, unplacedFiles, upsertArea } from "../../src/index.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "claude-code" } as Actor;

let project: string;
let store: Store;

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

// Ported from tmb's handler tests: each case calls the package's own area functions on a graph
// brought forward to the base branch.

/** Runs `read` on the graph brought forward to the base branch, then closes it. */
async function onGraph<T>(read: (view: GraphView) => T): Promise<T> {
  const view = await openView(project, store);
  try {
    return read(view);
  } finally {
    view.db.close();
  }
}

type AreaInput = { name: string; purpose: string; include: string[]; exclude?: string[]; parent?: string };

/** Writes an area as the planner, checked at the base branch's commit. */
const setArea = (input: AreaInput) => onGraph((view) => upsertArea(view.db, PLANNER, { exclude: [], ...input }, view.freshness.commit));

/** Writes an area that must be accepted, and returns it. */
async function area(input: AreaInput): Promise<Area> {
  const result = await setArea(input);
  if ("reason" in result) throw new Error(result.reason);
  return result.area;
}

const reasonOf = (result: object): string => ("reason" in result ? String(result.reason) : "accepted");

function filterFor(view: GraphView, options: { area?: string; skip?: string[] }): AreaFilters | null {
  const paths = areaFilter(view.db, view.layer, options);
  const symbols = symbolAreaFilter(view.db, view.layer, options);
  return paths === null || symbols === null ? null : { path: paths, symbol: symbols };
}

const cardAreas = (name: string) => onGraph((view) => lookupSymbol(view.db, view.layer, name).cards[0]!.areas);

describe("areas", () => {
  test("a fresh project has a tests area that holds its test files in the TypeScript, Python and Go layouts", async () => {
    const [areas, unplaced, of] = await onGraph(
      (view) =>
        [
          listAreas(view.db),
          unplacedFiles(view.db, view.layer, 50),
          areasOf(view.db, ["src/billing/invoice.test.ts", "__tests__/login.ts", "py/tests/test_tax.py", "py/shop/tax_test.py", "go/cart/cart_test.go", "go/cart/cart.go"]),
        ] as const,
    );
    expect(areas.map((a) => a.name)).toEqual([TESTS_AREA]);
    expect(areas[0]).toMatchObject({ builtin: true, status: "ok", files: 5 });
    for (const file of ["src/billing/invoice.test.ts", "__tests__/login.ts", "py/tests/test_tax.py", "py/shop/tax_test.py", "go/cart/cart_test.go"]) expect(of.get(file)).toEqual([TESTS_AREA]);
    expect(of.get("go/cart/cart.go")).toEqual([]);
    // Every product file is still in no area, listed with the count.
    expect(unplaced.count).toBe(9);
    expect(unplaced.files).toContain("src/util/strings.ts");
  });

  test("the planner writes an area by patterns; a pattern that matches no file is refused with the reason", async () => {
    expect(await area({ name: "billing", purpose: "Invoices and refunds.", include: ["src/billing"] })).toMatchObject({ name: "billing", files: 3, status: "ok", parent: null });
    expect(reasonOf(await setArea({ name: "payments", purpose: "Card payments.", include: ["src/payments/**"] }))).toContain("src/payments/**");
    expect(reasonOf(await setArea({ name: "nothing", purpose: "x", include: ["src/billing"], exclude: ["src/**"] }))).toContain("would hold no file");
    // One level of nesting.
    await area({ name: "login", purpose: "Sign-in.", include: ["src/login"] });
    await area({ name: "oauth", purpose: "Sign-in through Google.", include: ["src/login/oauth"], parent: "login" });
    expect(reasonOf(await setArea({ name: "google", purpose: "x", include: ["src/login/oauth/google.ts"], parent: "oauth" }))).toContain("one level deep");
  });

  test("a file's card and each of its functions' cards name its areas, the main one first", async () => {
    await area({ name: "login", purpose: "Sign-in.", include: ["src/login"] });
    await area({ name: "oauth", purpose: "Sign-in through Google.", include: ["src/login/oauth/**"], parent: "login" });
    await area({ name: "billing", purpose: "Invoices and refunds.", include: ["src/billing/**"] });
    expect(await cardAreas("googleLogin")).toEqual(["oauth", "login"]);
    expect(await cardAreas("src/login/oauth/google.ts")).toEqual(["oauth", "login"]);
    // A test file in billing's folder: the area whose pattern is the most literal comes first.
    expect(await cardAreas("src/billing/invoice.test.ts")).toEqual(["billing", TESTS_AREA]);
    const hits = await onGraph((view) => find(view.db, view.layer, "invoiceTotal"));
    expect(hits[0]).toMatchObject({ kind: "symbol", path: "src/billing/invoice.ts", areas: ["billing"] });
  });

  test("search and scope keep to an area, or leave one out", async () => {
    await area({ name: "billing", purpose: "Invoices and refunds.", include: ["src/billing"] });
    await area({ name: "login", purpose: "Sign-in.", include: ["src/login"] });
    await onGraph((view) => {
      // "invoice" is in billing's names and in a login string.
      const all = find(view.db, view.layer, "invoice");
      expect(all.some((h) => h.path.startsWith("src/billing/"))).toBe(true);
      const onlyLogin = find(view.db, view.layer, "invoice", 10, filterFor(view, { area: "login" }));
      expect(onlyLogin.every((h) => h.kind !== "dir" && h.path.startsWith("src/login/"))).toBe(true);
      const noTests = find(view.db, view.layer, "invoice", 10, filterFor(view, { skip: [TESTS_AREA] }));
      expect(noTests.some((h) => h.path === "src/billing/invoice.test.ts")).toBe(false);

      const scoped = scope(view.db, view.layer, { objective: "", anchors: ["invoiceTotal"] });
      expect(scoped.tests.map((t) => t.path)).toContain("src/billing/invoice.test.ts");
      expect(scoped.files.find((f) => f.path === "src/billing/invoice.ts")?.areas).toEqual(["billing"]);
      const lean = scope(view.db, view.layer, { objective: "", anchors: ["invoiceTotal"], filter: filterFor(view, { skip: [TESTS_AREA] }) });
      expect(lean.tests).toEqual([]);
      expect(lean.files.map((f) => f.path)).toContain("src/billing/invoice.ts");

      expect(() => filterFor(view, { area: "shipping" })).toThrow(UnknownAreaError);
      expect(() => filterFor(view, { area: "shipping" })).toThrow("billing");
    });
  });

  test("a rebuild keeps the areas; one whose files are gone is broken, one that grew by more than a quarter is for review", async () => {
    await area({ name: "billing", purpose: "Invoices and refunds.", include: ["src/billing/*.ts"], exclude: ["**/*.test.ts"] });
    await area({ name: "login", purpose: "Sign-in.", include: ["src/login"] });
    rmSync(path.join(project, "src/billing"), { recursive: true });
    write({ "src/login/reset.ts": "export function reset() {}\n", "src/login/mfa.ts": "export function mfa() {}\n" });
    commit("drop billing, grow login");
    await indexProject(project, store, { rebuild: true });
    const areas = await onGraph((view) => listAreas(view.db));
    const named = (name: string) => areas.find((a) => a.name === name)!;
    expect(named("billing")).toMatchObject({ status: "broken", files: 0 });
    expect(named("billing").statusReason).toContain("matches no file");
    expect(named("login")).toMatchObject({ status: "review", files: 4, filesWhenWritten: 2 });
    expect(named(TESTS_AREA).status).toBe("ok");
    // Writing it again clears the mark.
    expect(await area({ name: "login", purpose: "Sign-in.", include: ["src/login"] })).toMatchObject({ status: "ok", filesWhenWritten: 4 });
  });

  test("the main area is decided the same way every time: the most literal pattern, then the name that sorts first", async () => {
    // Both name the file by a pattern with as many characters before its first wildcard.
    await area({ name: "money", purpose: "x", include: ["src/billing/*.ts"] });
    await area({ name: "invoices", purpose: "x", include: ["src/billing/inv*"] });
    await area({ name: "billing", purpose: "x", include: ["src/billing/invoice.ts"] });
    // "src/billing/invoice.ts" is the most literal; "src/billing/inv*" and "src/billing/*.ts" differ by length; equal ones sort by name.
    expect(await cardAreas("src/billing/invoice.ts")).toEqual(["billing", "invoices", "money"]);
    await area({ name: "cash", purpose: "x", include: ["src/billing/*.ts"] });
    expect(await cardAreas("src/billing/refund.ts")).toEqual(["cash", "money"]);
  });

  test("the planner removes an area; tests stays, and a parent goes after its nested areas", async () => {
    await area({ name: "login", purpose: "Sign-in.", include: ["src/login"] });
    await area({ name: "oauth", purpose: "Google.", include: ["src/login/oauth"], parent: "login" });
    await onGraph((view) => {
      expect(reasonOf(removeArea(view.db, TESTS_AREA))).toContain("built in");
      expect(reasonOf(removeArea(view.db, "login"))).toContain("oauth");
      expect(reasonOf(removeArea(view.db, "billing"))).toStartWith("no area");
      expect(removeArea(view.db, "oauth")).toMatchObject({ removed: "oauth" });
      removeArea(view.db, "login");
      expect(listAreas(view.db).map((a) => a.name)).toEqual([TESTS_AREA]);
    });
  });

  test("the files in no area are listed with their count", async () => {
    await area({ name: "shop", purpose: "Everything under src.", include: ["src", "py", "go"] });
    expect(await onGraph((view) => unplacedFiles(view.db, view.layer, 10))).toEqual({ count: 2, files: [".gitignore", "README.md"] });
    expect(await onGraph((view) => unplacedFiles(view.db, view.layer, 0))).toEqual({ count: 2, files: [] });
  });

  test("a glob pattern: ** crosses folders, * stays in one, a folder holds its contents", () => {
    expect(globMatcher("src/**/*.ts")("src/a/b/c.ts")).toBe(true);
    expect(globMatcher("src/**/*.ts")("src/c.ts")).toBe(true);
    expect(globMatcher("src/*.ts")("src/a/c.ts")).toBe(false);
    expect(globMatcher("src/billing")("src/billing/x/y.ts")).toBe(true);
    expect(globMatcher("src/billing")("src/billing-old/y.ts")).toBe(false);
    expect(globMatcher("./src/billing/")("src/billing/y.ts")).toBe(true);
  });
});
