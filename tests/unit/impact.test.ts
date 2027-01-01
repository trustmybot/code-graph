// The change-sizing reads (trustmybot/code-graph#25): impact lists a symbol's callers at every depth
// over must edges, a cycle walked once, may-edge callers apart only when asked, and the covering
// tests; tests-for gives the deduplicated tests for several symbols; path gives the call paths
// shortest first within a cap. Each is a CLI command and an MCP tool, and none builds the graph.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "./rust-cli.ts";
import { callPaths, impact, type ImpactAnswer, lookupSymbol, openGraphDb, type PathAnswer, scope, testsFor, type TestsForAnswer } from "../../src/index.ts";
import { createServer } from "../../src/mcp/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const FILES: Record<string, string> = {
  "src/core.ts": [
    "export function leaf() { return 1; }",
    "export function mid() { return leaf(); }",
    "export function top() { return mid(); }",
    "export function ping(n: number): number { return n > 0 ? pong(n - 1) : leaf(); }",
    "export function pong(n: number): number { return ping(n); }",
    "export function lonely() { return 0; }",
    "export function viaMay() { return 3; }",
    "export function callsViaMay() { return viaMay(); }",
    "export function twin() { return 4; }",
    "",
  ].join("\n"),
  "src/dup.ts": "export function twin() { return 5; }\n",
  "tests/core.test.ts": ['import { top, ping } from "../src/core.ts";', "top();", "ping(1);", ""].join("\n"),
  "tests/mid.test.ts": ['import { mid } from "../src/core.ts";', "export function checkMid() { return mid(); }", ""].join("\n"),
};

let scratch: string;
let repo: string;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-impact-")));
  repo = path.join(scratch, "shop");
  gitRepo(repo, FILES);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
  // A may edge, as a type-based tool would make for a call it cannot pin to one target: viaMay may call leaf.
  const db = openGraphDb(repo);
  try {
    const id = (name: string) => (db.query("SELECT id FROM symbols WHERE layer = ? AND qualified_name = ? AND path = 'src/core.ts'").get(MAIN_LAYER, name) as { id: number }).id;
    db.query("INSERT INTO may_edges (layer, src_id, dst_id, kind, line, pos, candidates, rule) VALUES (?, ?, ?, 'calls', 7, 0, 2, 'override')").run(MAIN_LAYER, id("viaMay"), id("leaf"));
  } finally {
    db.close();
  }
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function withDb<T>(read: (db: ReturnType<typeof openGraphDb>) => T): T {
  const db = openGraphDb(repo);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

type Found = Extract<ImpactAnswer, { symbol: object }>;
const found = (answer: ImpactAnswer): Found => {
  if (answer.symbol === null) throw new Error(`expected a symbol, got ${JSON.stringify(answer)}`);
  return answer as Found;
};
const depths = (answer: Found) => Object.fromEntries(answer.callers.map((c) => [c.qualifiedName, c.depth]));

describe("impact", () => {
  test("lists the callers at every depth over must edges, each with its depth, a cycle walked once", () => {
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "leaf")));
    expect(answer.symbol).toEqual({ qualifiedName: "leaf", kind: "function", path: "src/core.ts", line: 1 });
    expect(depths(answer)).toEqual({ mid: 1, ping: 1, pong: 2, top: 2 });
    expect(answer.total).toBe(4);
    expect(answer.callers.map((c) => c.qualifiedName)).toEqual(["mid", "ping", "pong", "top"]);
    expect(answer.callers.find((c) => c.qualifiedName === "top")).toMatchObject({ calls: "mid", callLine: 3, path: "src/core.ts" });
    // The may edge from viaMay is neither listed nor counted without may.
    expect(answer.possibleCallers).toBeUndefined();
    expect(answer.callers.some((c) => c.qualifiedName === "viaMay" || c.qualifiedName === "callsViaMay")).toBe(false);
  });

  test("ends with the tests covering the symbol or any caller, test code never listed as a caller", () => {
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "leaf")));
    expect(answer.callers.some((c) => c.path.startsWith("tests/"))).toBe(false);
    expect(answer.tests.map((t) => t.test)).toEqual(["tests/core.test.ts", "tests/mid.test.ts"]);
    expect(answer.tests.find((t) => t.test === "tests/core.test.ts")).toEqual({ test: "tests/core.test.ts", reaches: { qualifiedName: "ping", path: "src/core.ts" }, depth: 2 });
    expect(answer.tests.find((t) => t.test === "tests/mid.test.ts")?.depth).toBe(2);
  });

  test("caps the walk at depth and pages the callers", () => {
    const shallow = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { maxDepth: 1 })));
    expect(depths(shallow)).toEqual({ mid: 1, ping: 1 });
    expect(shallow.depth).toBe(1);
    const page = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { limit: 2, offset: 1 })));
    expect(page.callers.map((c) => c.qualifiedName)).toEqual(["ping", "pong"]);
    expect(page).toMatchObject({ total: 4, offset: 1, limit: 2, more: 1 });
  });

  test("pages the tests as the callers, with their total and how many follow", () => {
    const first = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { limit: 1 })));
    expect(first.tests.map((t) => t.test)).toEqual(["tests/core.test.ts"]);
    expect(first).toMatchObject({ testTotal: 2, testMore: 1 });
    expect(first.possibleTestTotal).toBeUndefined();
    const second = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { limit: 1, offset: 1 })));
    expect(second.tests.map((t) => t.test)).toEqual(["tests/mid.test.ts"]);
    expect(second).toMatchObject({ testTotal: 2, testMore: 0 });
    const may = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { limit: 1, includePossible: true })));
    expect(may).toMatchObject({ possibleTests: [], possibleTestTotal: 0, possibleTestMore: 0 });
  });

  test("with includePossible, lists the callers reached only through possible calls apart, labelled, and leaves the must list and counts as they are", () => {
    const plain = found(withDb((db) => impact(db, MAIN_LAYER, "leaf")));
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { includePossible: true })));
    expect(answer.callers).toEqual(plain.callers);
    expect(answer.total).toBe(plain.total);
    expect(answer.tests).toEqual(plain.tests);
    expect(answer.possibleCallers?.map((c) => [c.qualifiedName, c.depth, c.label])).toEqual([
      ["viaMay", 1, "possible, 1 of 2"],
      ["callsViaMay", 2, "possible"],
    ]);
    expect(answer.possibleTotal).toBe(2);
    expect(answer.possibleTests).toEqual([]);
  });

  test("a file's impact is the callers of each of its symbols, from outside it", () => {
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "src/dup.ts")));
    expect(answer.symbol.kind).toBe("file");
    expect(answer.callers).toEqual([]);
    const core = found(withDb((db) => impact(db, MAIN_LAYER, "src/core.ts")));
    expect(core.callers).toEqual([]);
    expect(core.tests.map((t) => t.test)).toEqual(["tests/core.test.ts", "tests/mid.test.ts"]);
  });

  test("an ambiguous name answers with the candidates, and --path or path#name picks one; a missing name gives the nearest", () => {
    const ambiguous = withDb((db) => impact(db, MAIN_LAYER, "twin"));
    expect(ambiguous.symbol).toBeNull();
    if (ambiguous.symbol !== null) return;
    expect(ambiguous.miss.candidates?.map((c) => c.path).sort()).toEqual(["src/core.ts", "src/dup.ts"]);
    expect(found(withDb((db) => impact(db, MAIN_LAYER, "twin", { path: "src/dup.ts" }))).symbol.path).toBe("src/dup.ts");
    expect(found(withDb((db) => impact(db, MAIN_LAYER, "src/dup.ts#twin"))).symbol.path).toBe("src/dup.ts");
    const missing = withDb((db) => impact(db, MAIN_LAYER, "leafs"));
    expect(missing.symbol === null && missing.miss.nearest?.map((n) => n.qualifiedName)).toContain("leaf");
  });
});

describe("tests-for", () => {
  test("returns the deduplicated tests covering the symbols directly or through their callers", () => {
    const answer = withDb((db) => testsFor(db, MAIN_LAYER, ["mid", "leaf", "pong"]));
    expect(answer.symbols.map((s) => s.qualifiedName)).toEqual(["mid", "leaf", "pong"]);
    // Nearest first: mid.test.ts calls mid; core.test.ts calls top, which calls mid, so it is two calls away.
    expect(answer.tests.map((t) => [t.test, t.depth])).toEqual([
      ["tests/mid.test.ts", 1],
      ["tests/core.test.ts", 2],
    ]);
    expect(answer.tests.find((t) => t.test === "tests/mid.test.ts")).toEqual({ test: "tests/mid.test.ts", reaches: { qualifiedName: "mid", path: "src/core.ts" }, depth: 1, symbol: "mid" });
    expect(answer.misses).toEqual([]);
  });

  test("names a symbol with no test as covered by none, and an unknown name as a miss", () => {
    const answer = withDb((db) => testsFor(db, MAIN_LAYER, ["lonely", "nothingLikeThis"]));
    expect(answer.tests).toEqual([]);
    expect(answer.misses.map((m) => m.name)).toEqual(["nothingLikeThis"]);
  });
});

// A class answers for its members, as a file does for its symbols (trustmybot/code-graph#76). The rule
// is by containment in the graph, so the Python class follows it as the TypeScript one does.
describe("a class and its members", () => {
  /** More callers of one method than a card lists (CARD_LIST_MAX of rust/read/src/card.rs). */
  const MANY = 53;
  const CLASS_FILES: Record<string, string> = {
    "src/queries.ts": [
      "export class Queries {",
      "  static made = 0;",
      "  constructor() {}",
      "  static summary() { return Queries.detail(); }",
      "  static detail() { return 1; }",
      "  static unused() { return 2; }",
      "}",
      "export class Lone { static quiet() { return 3; } }",
      "export class Busy { static run() { return 4; } }",
      "export class Held { go() { return 5; } }",
      "",
    ].join("\n"),
    "src/make.ts": ['import { Queries } from "./queries.ts";', "export function make() { return new Queries(); }", ""].join("\n"),
    "src/report.ts": [
      'import { Queries } from "./queries.ts";',
      "export function report() { return Queries.summary() + Queries.detail(); }",
      "export function page() { return report(); }",
      "",
    ].join("\n"),
    "src/busy.ts": ['import { Busy } from "./queries.ts";', ...Array.from({ length: MANY }, (_, i) => `export function busy${String(i).padStart(2, "0")}() { return Busy.run(); }`), ""].join("\n"),
    "tests/make.test.ts": ['import { make } from "../src/make.ts";', "make();", ""].join("\n"),
    "tests/page.test.ts": ['import { page } from "../src/report.ts";', "page();", ""].join("\n"),
    // One caller of more members than a row names (ROW_MEMBERS_MAX of rust/read/src/card.rs).
    "src/wide.ts": ["export class Wide {", ...Array.from({ length: 12 }, (_, i) => `  static m${String(i).padStart(2, "0")}() { return ${i}; }`), "}", `export function all() { return ${Array.from({ length: 12 }, (_, i) => `Wide.m${String(i).padStart(2, "0")}()`).join(" + ")}; }`, ""].join("\n"),
    "src/holder.ts": "export function callsHeld() { return 6; }\n",
    "shop/cart.py": ["class Cart:", "    @staticmethod", "    def total():", "        return 1", ""].join("\n"),
    "shop/bill.py": ["from shop.cart import Cart", "", "def bill():", "    return Cart.total()", ""].join("\n"),
    "tests/test_bill.py": ["from shop.bill import bill", "", "def test_bill():", "    assert bill() == 1", ""].join("\n"),
    // A test class: its own test method is what covers its helper.
    "tests/test_kit.py": ["class TestKit:", "    @staticmethod", "    def helper():", "        return 1", "    def test_it(self):", "        assert TestKit.helper() == 1", ""].join("\n"),
  };
  let classRepo: string;

  beforeAll(async () => {
    classRepo = path.join(scratch, "classes");
    gitRepo(classRepo, CLASS_FILES);
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: () => {}, cwd: classRepo })).toBe(0);
    // A call on a held instance, as a type-based tool would prove it: its file never imports the class.
    read((db) => {
      const id = (name: string) => (db.query("SELECT id FROM symbols WHERE layer = ? AND qualified_name = ?").get(MAIN_LAYER, name) as { id: number }).id;
      db.query("INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, line, resolution, call_state) VALUES (?, ?, ?, 'go', 'calls', 1, 'exact', 'resolved')").run(MAIN_LAYER, id("callsHeld"), id("Held.go"));
    });
  });

  function read<T>(ask: (db: ReturnType<typeof openGraphDb>) => T): T {
    const db = openGraphDb(classRepo);
    try {
      return ask(db);
    } finally {
      db.close();
    }
  }
  const cardOf = (name: string) => read((db) => lookupSymbol(db, MAIN_LAYER, name)).cards[0]!;
  const testsOf = (name: string) => read((db) => testsFor(db, MAIN_LAYER, [name])).tests.map((t) => t.test);
  const callersOf = (name: string) => found(read((db) => impact(db, MAIN_LAYER, name))).callers.map((c) => c.qualifiedName);

  test("impact and tests-for on a class hold the outside callers and the tests of each member", () => {
    expect(callersOf("Queries.summary")).toEqual(["report", "page"]);
    expect(callersOf("Queries")).toEqual(["make", "report", "page"]);
    const answer = found(read((db) => impact(db, MAIN_LAYER, "Queries")));
    expect(answer.symbol.qualifiedName).toBe("Queries");
    expect(answer.callers.find((c) => c.qualifiedName === "report")).toMatchObject({ depth: 1, calls: "Queries.summary" });
    expect(testsOf("Queries.summary")).toEqual(["tests/page.test.ts"]);
    expect(testsOf("Queries").sort()).toEqual(["tests/make.test.ts", "tests/page.test.ts"]);
    // Held is named by nothing but the calls of its methods, so only its members lead anywhere.
    expect(callersOf("Cart")).toEqual(["bill"]);
    expect(testsOf("Cart")).toEqual(["tests/test_bill.py"]);
    expect(callersOf("Held")).toEqual(["callsHeld"]);
    for (const member of ["Queries.summary", "Queries.detail", "Queries.unused", "Queries.made"]) {
      for (const covering of testsOf(member)) expect(testsOf("Queries")).toContain(covering);
    }
  });

  test("the card lists the members' outside callers once each, apart from the class's own callers", () => {
    const card = cardOf("Queries");
    // The class's own callers stay as they are: who constructs it or names it.
    expect(card.callers.map((c) => c.qualifiedName)).toEqual(["make", "Queries.summary", "report"]);
    expect(cardOf("Held").callers).toEqual([]);
    // summary calling detail is inside the class; report calls both members and is one row.
    expect(card.memberCallers).toEqual([
      { qualifiedName: "report", kind: "function", path: "src/report.ts", lines: [2], moreLines: 0, members: ["Queries.detail", "Queries.summary"], moreMembers: 0 },
    ]);
    expect(card.more.memberCallers).toBe(0);
  });

  test("the card's member callers are bounded, with a count of the rest", () => {
    const card = cardOf("Busy");
    expect(card.memberCallers).toHaveLength(50);
    expect(card.more.memberCallers).toBe(MANY - 50);
    const [wide] = cardOf("Wide").memberCallers ?? [];
    expect(wide).toMatchObject({ qualifiedName: "all", lines: [15], moreMembers: 2 });
    expect(wide?.members).toEqual(Array.from({ length: 10 }, (_, i) => `Wide.m0${i}`));
  });

  test("a card with no member caller has neither the list nor its count", () => {
    for (const name of ["Lone", "Queries.summary", "report", "src/queries.ts"]) {
      const card = cardOf(name);
      expect("memberCallers" in card).toBe(false);
      expect("memberCallers" in card.more).toBe(false);
    }
  });

  test("the card's tests are those of tests-for, on a class of either language", () => {
    for (const name of ["Queries", "Cart", "TestKit", "Lone"]) expect(cardOf(name).tests).toEqual(testsOf(name));
    expect(testsOf("Cart")).toEqual(["tests/test_bill.py"]);
    expect(cardOf("Cart").memberCallers?.map((c) => [c.qualifiedName, c.members])).toEqual([["bill", ["Cart.total"]]]);
  });

  test("a test class keeps the test its members give: a test method calling a helper of the class", () => {
    expect(testsOf("TestKit.helper")).toEqual(["tests/test_kit.py"]);
    expect(testsOf("TestKit")).toEqual(["tests/test_kit.py"]);
  });

  test("a scope anchored on a class gains its members' tests, and no file through the member callers", () => {
    const answer = read((db) => scope(db, MAIN_LAYER, { objective: "", anchors: ["Cart"] }));
    expect(Object.fromEntries([...answer.files, ...answer.tests].map((f) => [f.path, f.via]))).toEqual({
      "shop/cart.py": ["anchor"],
      // `Cart.total()` reads the name Cart, so bill is a caller of the class too.
      "shop/bill.py": ["caller:Cart", "import:Cart"],
      "tests/test_bill.py": ["test:Cart"],
    });
    // Only a member's call reaches src/holder.ts: the card lists it, the scope does not widen by it.
    expect(cardOf("Held").memberCallers?.map((c) => c.path)).toEqual(["src/holder.ts"]);
    const held = read((db) => scope(db, MAIN_LAYER, { objective: "", anchors: ["Held"] }));
    expect([...held.files, ...held.tests].map((f) => f.path)).toEqual(["src/queries.ts"]);
  });

  test("`code-graph symbol` prints the member callers under their own title", async () => {
    const out: string[] = [];
    expect(await runCli(["symbol", "Queries"], { out: (t) => out.push(t), err: () => {}, cwd: classRepo })).toBe(0);
    expect(out.join("\n")).toContain("  members called by:\n    report  src/report.ts:2  calls Queries.detail, Queries.summary");
  });
});

describe("code that reads or writes data", () => {
  const DATA_FILES: Record<string, string> = {
    "shop/cart.py": [
      "class Cart:",
      "    rate = 2",
      "    limit = 9",
      "",
      "def price():",
      "    return Cart.rate * 3",
      "",
      "def discount():",
      "    Cart.rate = Cart.rate - 1",
      "",
      "def reset():",
      "    Cart.rate = 2",
      "",
      "def report():",
      "    return price()",
      "",
      "def close():",
      "    reset()",
      "",
    ].join("\n"),
    "shop/till.py": ["from shop.cart import Cart", "", "class Till(Cart):", "    def room(self):", "        return self.limit", ""].join("\n"),
    "tests/test_rate.py": ["from shop.cart import Cart", "", "def test_rate():", "    assert Cart.rate == 2", ""].join("\n"),
    "config/app.json": '{\n  "server": {\n    "port": 1,\n    "host": "a"\n  },\n  "name": "shop"\n}\n',
    "src/server.ts": [
      'import conf from "../config/app.json";',
      "export function port() { return conf.server.port; }",
      "export function listen() { return port(); }",
      "export function title() { return conf.name; }",
      "",
    ].join("\n"),
    "tests/server.test.ts": ['import { listen } from "../src/server.ts";', "listen();", ""].join("\n"),
    "src/orders.ts": [
      "declare const db: { query(sql: string): { all(): unknown[]; run(): void } };",
      'export function addOrder() { db.query("INSERT INTO orders (id) VALUES (1)").run(); }',
      'export function listOrders() { return db.query("SELECT id FROM orders").all(); }',
      "export function showOrders() { return listOrders(); }",
      "export function placeOrder() { addOrder(); }",
      "",
    ].join("\n"),
    "tests/orders.test.ts": ["declare const db: { query(sql: string): { all(): unknown[] } };", 'db.query("SELECT id FROM orders").all();', ""].join("\n"),
  };
  let dataRepo: string;

  beforeAll(async () => {
    dataRepo = path.join(scratch, "data");
    gitRepo(dataRepo, DATA_FILES);
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: () => {}, cwd: dataRepo })).toBe(0);
  });

  function read<T>(ask: (db: ReturnType<typeof openGraphDb>) => T): T {
    const db = openGraphDb(dataRepo);
    try {
      return ask(db);
    } finally {
      db.close();
    }
  }
  const rowsOf = (name: string) => found(read((db) => impact(db, MAIN_LAYER, name))).callers.map((c) => [c.depth, c.dataUse ?? `${c.qualifiedName} calls ${c.calls}`]);
  const testsOf = (name: string) => read((db) => testsFor(db, MAIN_LAYER, [name])).tests.map((t) => t.test);

  test("a field's impact starts from the code that reads or writes it, each row saying which, then goes on to the callers", () => {
    expect(rowsOf("Cart.rate")).toEqual([
      [1, "discount reads and writes Cart.rate"],
      [1, "price reads Cart.rate"],
      [1, "reset writes Cart.rate"],
      [2, "close calls reset"],
      [2, "report calls price"],
    ]);
  });

  test("a settings key's impact holds its readers, and a section's and a file's those of every key below", () => {
    const port = [
      [1, "port reads server.port"],
      [2, "listen calls port"],
    ];
    expect(rowsOf("server.port")).toEqual(port);
    expect(rowsOf("server")).toEqual(port);
    expect(rowsOf("server.host")).toEqual([]);
    expect(rowsOf("config/app.json")).toEqual([port[0]!, [1, "title reads name"], port[1]!]);
    expect(testsOf("server")).toEqual(["tests/server.test.ts"]);
  });

  test("a table's impact holds its readers and writers", () => {
    expect(rowsOf("orders")).toEqual([
      [1, "addOrder writes orders"],
      [1, "listOrders reads orders"],
      [2, "placeOrder calls addOrder"],
      [2, "showOrders calls listOrders"],
    ]);
  });

  test("a type's and a file's impact hold the uses of their fields from outside", () => {
    expect(rowsOf("Cart")).toContainEqual([1, "Till.room reads Cart.limit"]);
    // `Cart.rate` names the class as well, so price is listed once, by that reference.
    expect(rowsOf("Cart").filter(([, row]) => String(row).startsWith("price "))).toEqual([[1, "price calls Cart"]]);
    expect(rowsOf("shop/cart.py")).toContainEqual([1, "Till.room reads Cart.limit"]);
  });

  test("a test that uses the data covers it, for tests-for, the card and a scope alike", () => {
    for (const [name, covering] of [["Cart.rate", "tests/test_rate.py"], ["orders", "tests/orders.test.ts"]] as const) {
      expect(testsOf(name)).toEqual([covering]);
      expect(read((db) => lookupSymbol(db, MAIN_LAYER, name)).cards[0]!.tests).toEqual([covering]);
      expect(read((db) => scope(db, MAIN_LAYER, { objective: "", anchors: [name] })).tests.map((t) => t.path)).toEqual([covering]);
    }
    expect(testsOf("Cart.limit")).toEqual([]);
  });

  test("a writer's impact and tests do not reach the other users of what it writes", () => {
    expect(rowsOf("reset")).toEqual([[1, "close calls reset"]]);
    expect(testsOf("reset")).toEqual([]);
    expect(rowsOf("addOrder")).toEqual([[1, "placeOrder calls addOrder"]]);
    expect(testsOf("addOrder")).toEqual([]);
    expect(read((db) => scope(db, MAIN_LAYER, { objective: "", anchors: ["addOrder"] })).tests).toEqual([]);
  });

  test("the command says that a row reads or writes", async () => {
    const out: string[] = [];
    expect(await runCli(["impact", "Cart.rate"], { out: (t) => out.push(t), err: () => {}, cwd: dataRepo })).toBe(0);
    expect(out.join("\n")).toContain("   1  discount  shop/cart.py:9  reads and writes Cart.rate\n   1  price  shop/cart.py:6  reads Cart.rate\n");
  });
});

// The languages the graph reads tell names apart by case, so a name written exactly as one symbol is
// asks about that symbol, whatever other symbol differs from it only by case.
describe("names that differ only by case", () => {
  const CASE_FILES: Record<string, string> = {
    "src/totals.ts": [
      "export function invoiceTotals() { return 1; }",
      "export class Ledger { static close() { return 2; } }",
      "export function reopen() { return 3; }",
      "",
    ].join("\n"),
    "src/types.ts": ["export type InvoiceTotals = { sum: number };", "export class ledger { static Close() { return 4; } }", ""].join("\n"),
    "src/page.ts": ['import { invoiceTotals, Ledger } from "./totals.ts";', "export function page() { return invoiceTotals() + Ledger.close(); }", ""].join("\n"),
    "src/other.ts": "export function reopen() { return 5; }\nexport function Reopen() { return 6; }\n",
    "tests/page.test.ts": ['import { page } from "../src/page.ts";', "page();", ""].join("\n"),
  };
  let caseRepo: string;

  beforeAll(async () => {
    caseRepo = path.join(scratch, "cases");
    gitRepo(caseRepo, CASE_FILES);
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: () => {}, cwd: caseRepo })).toBe(0);
  });

  function read<T>(ask: (db: ReturnType<typeof openGraphDb>) => T): T {
    const db = openGraphDb(caseRepo);
    try {
      return ask(db);
    } finally {
      db.close();
    }
  }
  const candidatesOf = (name: string) => {
    const answer = read((db) => impact(db, MAIN_LAYER, name));
    return answer.symbol === null ? answer.miss.candidates?.map((c) => `${c.path}#${c.qualifiedName}`).sort() : answer.symbol;
  };

  test("the one symbol of exactly that name is the answer of tests-for, symbol, impact, path and a scope's anchor", () => {
    for (const [name, file] of [["invoiceTotals", "src/totals.ts"], ["InvoiceTotals", "src/types.ts"], ["Ledger.close", "src/totals.ts"], ["ledger.Close", "src/types.ts"]] as const) {
      const tests = read((db) => testsFor(db, MAIN_LAYER, [name]));
      expect(tests.misses).toEqual([]);
      expect(tests.symbols.map((s) => [s.qualifiedName, s.path])).toEqual([[name, file]]);
      expect(read((db) => lookupSymbol(db, MAIN_LAYER, name)).cards.map((c) => [c.symbol.qualifiedName, c.symbol.path])).toEqual([[name, file]]);
      expect(found(read((db) => impact(db, MAIN_LAYER, name))).symbol).toMatchObject({ qualifiedName: name, path: file });
      const scoped = read((db) => scope(db, MAIN_LAYER, { objective: "", anchors: [name] }));
      expect(scoped.files.filter((f) => f.via.includes("anchor")).map((f) => f.path)).toEqual([file]);
    }
    expect(read((db) => testsFor(db, MAIN_LAYER, ["invoiceTotals"])).tests.map((t) => t.test)).toEqual(["tests/page.test.ts"]);
    expect("misses" in read((db) => callPaths(db, MAIN_LAYER, "page", "invoiceTotals"))).toBe(false);
  });

  test("with no symbol of exactly that name, those that differ by case are the candidates", () => {
    expect(candidatesOf("INVOICETOTALS")).toEqual(["src/totals.ts#invoiceTotals", "src/types.ts#InvoiceTotals"]);
    expect(read((db) => testsFor(db, MAIN_LAYER, ["INVOICETOTALS"])).misses[0]?.candidates).toHaveLength(2);
    // One that differs by case alone in the whole graph, or in the file named, is still found.
    expect(candidatesOf("PAGE")).toMatchObject({ qualifiedName: "page" });
    expect(candidatesOf("src/types.ts#invoiceTotals")).toMatchObject({ qualifiedName: "InvoiceTotals" });
  });

  test("two symbols of exactly that name stay ambiguous, without the one that differs by case", () => {
    expect(candidatesOf("reopen")).toEqual(["src/other.ts#reopen", "src/totals.ts#reopen"]);
    expect(candidatesOf("src/other.ts#reopen")).toMatchObject({ qualifiedName: "reopen", path: "src/other.ts" });
  });
});

describe("path", () => {
  test("returns the call paths shortest first, with the line of each call", () => {
    const answer = withDb((db) => callPaths(db, MAIN_LAYER, "top", "leaf"));
    if ("misses" in answer) throw new Error("expected paths");
    expect(answer.paths).toEqual([
      {
        length: 2,
        steps: [
          { qualifiedName: "top", kind: "function", path: "src/core.ts", line: 3 },
          { qualifiedName: "mid", kind: "function", path: "src/core.ts", line: 2, callLine: 3 },
          { qualifiedName: "leaf", kind: "function", path: "src/core.ts", line: 1, callLine: 2 },
        ],
      },
    ]);
    expect(answer.cut).toBe(false);
  });

  test("orders several paths by length, a cycle never repeated in one", () => {
    const answer = withDb((db) => callPaths(db, MAIN_LAYER, "pong", "leaf"));
    if ("misses" in answer) throw new Error("expected paths");
    expect(answer.paths.map((p) => p.steps.map((s) => s.qualifiedName))).toEqual([["pong", "ping", "leaf"]]);
  });

  test("says so, with the cap, when no path is within it", () => {
    const none = withDb((db) => callPaths(db, MAIN_LAYER, "leaf", "top")) as Extract<PathAnswer, { paths: unknown }>;
    expect(none.paths).toEqual([]);
    expect(none.note).toBe("No call path from leaf to top within 8 calls; pass a larger max depth to look further.");
    const capped = withDb((db) => callPaths(db, MAIN_LAYER, "top", "leaf", 1)) as Extract<PathAnswer, { paths: unknown }>;
    expect(capped.paths).toEqual([]);
    expect(capped.note).toContain("within 1 calls");
  });

  test("an ambiguous end answers with its candidates", () => {
    const answer = withDb((db) => callPaths(db, MAIN_LAYER, "top", "twin"));
    expect("misses" in answer && answer.misses[0]?.candidates?.length).toBe(2);
  });
});

describe("the command line and the MCP tools", () => {
  async function cg(args: string[], cwd = repo): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  async function connect(): Promise<Client> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    return client;
  }

  const text = (result: CallToolResult): string => (result.content[0]?.type === "text" ? result.content[0].text : "");

  test("`code-graph impact` prints the callers by depth and the tests, possible callers only with --include-possible", async () => {
    const run = await cg(["impact", "leaf"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("Callers (4):");
    expect(run.out).toContain("   2  top  src/core.ts:3  calls mid");
    expect(run.out).toContain("Tests (2):");
    expect(run.out).not.toContain("viaMay");
    const may = await cg(["impact", "leaf", "--include-possible"]);
    expect(may.out).toContain("Possible callers, reached only through a possible, unproven call (2):");
    expect(may.out).toContain("viaMay  src/core.ts:7  calls leaf  [possible, 1 of 2]");
    const json = JSON.parse((await cg(["impact", "leaf", "--depth", "1", "--json"])).out) as Found;
    expect(json.callers.map((c) => c.qualifiedName)).toEqual(["mid", "ping"]);
    const ambiguous = await cg(["impact", "twin"]);
    expect(ambiguous.out).toContain("twin names 2 symbols; pick one with --path <file> or path#name:");
    expect((await cg(["impact", "leaf", "--limit", "1"])).out).toMatch(/Tests \(2\):\n.*tests\/core\.test\.ts.*\n  …and 1 more; pass --offset 1\./);
    const usage = await cg(["impact"]);
    expect(usage.code).toBe(2);
    expect((await cg(["impact", "leaf", "--depth", "0"])).err).toContain("--depth must be a whole number from 1, got 0");
  });

  test("`code-graph tests-for` and `code-graph path` print their answers", async () => {
    const tests = await cg(["tests-for", "mid", "leaf"]);
    expect(tests.code).toBe(0);
    expect(tests.out).toContain("Tests for mid, leaf (2):");
    expect(tests.out).toContain("tests/mid.test.ts  depth 1, reaches mid  src/core.ts, for mid");
    const json = JSON.parse((await cg(["tests-for", "leaf", "--json"])).out) as TestsForAnswer;
    expect(json.tests.map((t) => t.test)).toEqual(["tests/core.test.ts", "tests/mid.test.ts"]);
    expect((await cg(["tests-for"])).code).toBe(2);
    const paths = await cg(["path", "top", "leaf"]);
    expect(paths.code).toBe(0);
    expect(paths.out).toContain("Path 1 (2 calls):\n  top  src/core.ts:3\n  → mid  src/core.ts:2  (called at line 3)\n  → leaf  src/core.ts:1  (called at line 2)");
    expect((await cg(["path", "leaf", "top", "--max-depth", "3"])).out).toContain("No call path from leaf to top within 3 calls");
    expect((await cg(["path", "top"])).code).toBe(2);
    expect((await cg(["path", "top", "leaf", "--max-depth", "21"])).code).toBe(2);
  });

  // Each tool with a name two files define: its command, its MCP tool and arguments, and the file of the symbol it answers for.
  type Nodes = { path: string }[];
  const FILE_FORMS: [string, (name: string) => string[], (name: string) => Record<string, unknown>, (answer: never) => Nodes][] = [
    ["symbol", (name) => ["symbol", name], (name) => ({ name }), (answer: { cards: { symbol: { path: string } }[] }) => answer.cards.map((card) => card.symbol)],
    ["impact", (name) => ["impact", name], (name) => ({ name }), (answer: { symbol: { path: string } }) => [answer.symbol]],
    ["tests_for", (name) => ["tests-for", name], (name) => ({ names: [name] }), (answer: { symbols: Nodes }) => answer.symbols],
    ["path", (name) => ["path", name, name], (name) => ({ from: name, to: name }), (answer: { from: { path: string }; to: { path: string } }) => [answer.from, answer.to]],
    ["scope", (name) => ["scope", "--anchor", name], (name) => ({ anchors: [name] }), (answer: { files: (Nodes[number] & { via: string[] })[] }) => answer.files.filter((file) => file.via.includes("anchor"))],
  ];

  test.each(FILE_FORMS)("%s takes a name's file as path#name and apart, and refuses two files", async (tool, command, input, nodes) => {
    const client = await connect();
    try {
      const call = async (args: Record<string, unknown>) => (await client.callTool({ name: `code_graph_${tool}`, arguments: args })) as CallToolResult;
      for (const file of ["src/core.ts", "src/dup.ts"]) {
        const joined = await cg([...command(`${file}#twin`), "--json"]);
        const apart = await cg([...command("twin"), "--path", file, "--json"]);
        const both = await cg([...command(`${file}#twin`), "--path", `./${file}`, "--json"]);
        const answer = JSON.parse(joined.out) as never;
        expect([...new Set(nodes(answer).map((node) => node.path))]).toEqual([file]);
        expect(JSON.parse(apart.out)).toEqual(answer);
        expect(JSON.parse(both.out)).toEqual(answer);
        for (const args of [input(`${file}#twin`), { ...input("twin"), path: file }]) {
          expect([...new Set(nodes(JSON.parse(text(await call(args))) as never).map((node) => node.path))]).toEqual([file]);
        }
      }
      const refusal = "src/dup.ts#twin names the file src/dup.ts, but the path given is src/core.ts";
      const run = await cg([...command("src/dup.ts#twin"), "--path", "src/core.ts"]);
      expect(run.code).toBe(1);
      expect(run.err).toContain(refusal);
      const refused = await call({ ...input("src/dup.ts#twin"), path: "src/core.ts" });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain(refusal);
    } finally {
      await client.close();
    }
  });

  test("a name several files define offers forms the command takes", async () => {
    for (const args of [["impact", "twin"], ["tests-for", "twin"], ["path", "twin", "top"]]) {
      expect((await cg(args)).out).toContain("twin names 2 symbols; pick one with --path <file> or path#name:");
    }
  });

  test("the commands never build: with no graph they say to index, and make none", async () => {
    const bare = path.join(scratch, "bare");
    gitRepo(bare, { "a.ts": "export function a() { return 1; }\n" });
    for (const args of [["impact", "a"], ["tests-for", "a"], ["path", "a", "a"]]) {
      const run = await cg(args, bare);
      expect(run.code).toBe(1);
      expect(run.err).toContain("code-graph index");
    }
    expect(existsSync(path.join(bare, ".code-graph"))).toBe(false);
  });

  test("code_graph_impact, code_graph_tests_for and code_graph_path are listed read-only and answer as the queries do", async () => {
    const client = await connect();
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ["code_graph_impact", "code_graph_tests_for", "code_graph_path"]) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        expect(tool?.inputSchema.additionalProperties).toBe(false);
      }
      expect(Object.keys(tools.find((t) => t.name === "code_graph_impact")?.inputSchema.properties ?? {})).toEqual(["name", "path", "depth", "include_possible", "unreachable", "limit", "offset"]);
      const impactAnswer = JSON.parse(text((await client.callTool({ name: "code_graph_impact", arguments: { name: "leaf", include_possible: true } })) as CallToolResult)) as Found;
      expect(impactAnswer.callers).toEqual(withDb((db) => found(impact(db, MAIN_LAYER, "leaf"))).callers);
      expect(impactAnswer.possibleCallers?.map((c) => c.label)).toEqual(["possible, 1 of 2", "possible"]);
      const testsAnswer = JSON.parse(text((await client.callTool({ name: "code_graph_tests_for", arguments: { names: ["mid", "leaf"] } })) as CallToolResult)) as TestsForAnswer;
      expect(testsAnswer.tests).toEqual(withDb((db) => testsFor(db, MAIN_LAYER, ["mid", "leaf"])).tests);
      const pathAnswer = JSON.parse(text((await client.callTool({ name: "code_graph_path", arguments: { from: "top", to: "leaf", max_depth: 2 } })) as CallToolResult)) as PathAnswer;
      expect("paths" in pathAnswer && pathAnswer.paths.length).toBe(1);
      const badMay = (await client.callTool({ name: "code_graph_impact", arguments: { name: "leaf", include_possible: "yes" } })) as CallToolResult;
      expect(badMay.isError).toBe(true);
      expect(text(badMay)).toBe('include_possible must be true or false, got "yes"');
      const noNames = (await client.callTool({ name: "code_graph_tests_for", arguments: { names: [] } })) as CallToolResult;
      expect(noNames.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
