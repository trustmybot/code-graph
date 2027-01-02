// lookupSymbol and symbolCard from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"):
// each lookup answers exactly what lookupSymbol in the deleted src/lookups.ts answered on the same
// graph.db and layer, frozen in tests/fixtures/expected/unit/native/lookup-symbol.json
// (tests/lib/frozen.ts). The graph is built with type-based resolution, so calls carry states and
// reasons and member calls get may edges; areas and concepts are written with the package's API. Each test also asserts the case it claims is in the answer,
// so no parity passes on an empty list. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, openGraphDb, type SymbolCard, TESTS_AREA, upsertArea, upsertConcept } from "../../../src/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { callPathsNative, impactNative, lookupSymbolNative, scopeNative, type SymbolLookup, symbolLinesNative, testsForNative, unresolvedCallsNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const frozen = frozenAnswers(import.meta.path);
/** The most rows a card lists (CARD_LIST_MAX of the deleted src/lookups.ts). */
const CARD_LIST_MAX = 50;
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");
const pad = (i: number) => String(i).padStart(2, "0");
/** More of something than a card or a lookup lists. */
const OVER_CARD = CARD_LIST_MAX + 5;
const HANDLERS = 12;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\nnode_modules/\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, resolveJsonModule: true } }),
  // A function with callers, importers and callees: a missing package's call has a reason, and an
  // immediately invoked arrow function, which has no node, runs the function's own code.
  "src/core/price.ts": lines(
    'import { spin } from "spinner-kit";',
    "export function round(n: number): number { return n; }",
    "export function price(n: number): number {",
    "  console.log(n);",
    "  return round(n) + spin(n) + (() => n)();",
    "}",
    "export class Cart {",
    "  total(): number { return price(1); }",
    "}",
  ),
  // A product caller, reached by a test in two hops.
  "src/core/checkout.ts": lines('import { price } from "./price";', "export function checkout(): number { return price(2); }"),
  "tests/checkout.test.ts": lines('import { checkout } from "../src/core/checkout";', "checkout();"),
  "tests/price.test.ts": lines('import { price } from "../src/core/price";', "price(3);"),
  // A test function inside a production file, placed in the tests area.
  "src/core/selftest.ts": lines('import { price } from "./price";', "export function testPrice(): number { return price(4); }"),
  // More callers of one function than a card lists.
  "src/core/many.ts": lines('import { round } from "./price";', ...Array.from({ length: OVER_CARD }, (_, i) => `export function useRound${pad(i)}(): number { return round(${i}); }`)),
  // More symbols of one name than a lookup answers.
  ...Object.fromEntries(Array.from({ length: HANDLERS }, (_, i) => [`src/handlers/h${pad(i)}.ts`, `export function handle(): number { return ${i}; }\n`])),
  // A call no proven receiver resolves, naming `handle`.
  "py/calls.py": lines("def dispatch(x):", "    return x.handle()"),
  // A call of `log` no receiver resolves, in a file before src/core/price.ts's external console.log:
  // the calls to `log` come in states unresolved then external, the reverse of their usual order.
  "py/notes.py": lines("def note(x):", '    return x.log("n")'),
  // A member declared with no body and no node of its own, filled by two classes: may edges from the call.
  "src/runners.ts": lines(
    "export type Named = { label: string };",
    "export type Runner = Named & { run(input: string): void };",
    "export class FastRunner implements Runner {",
    '  label = "fast";',
    "  run(input: string): void {}",
    "}",
    "export class SlowRunner implements Runner {",
    '  label = "slow";',
    "  run(input: string): void {}",
    "}",
    "export function go(r: Runner): void {",
    '  r.run("go");',
    "}",
  ),
  // Settings keys and their readers.
  "config/app.json": lines("{", '  "version": "1.0.0",', '  "server": {', '    "host": "h",', '    "port": 1', "  }", "}"),
  "src/server.ts": lines(
    'import app from "../config/app.json";',
    "export function readPort(): number {",
    "  return app.server.port + app.server.port;",
    "}",
    "export function readHost(): string {",
    "  return app.server.host;",
    "}",
  ),
  // A table written in one function and read in others.
  "db/schema.sql": "CREATE TABLE orders (id INTEGER PRIMARY KEY, big INTEGER);\n",
  "src/orders.ts": lines(
    "declare const db: { run(s: string): unknown; query(s: string): unknown };",
    "export function saveOrder(id: number) {",
    '  db.run("INSERT INTO orders (id) VALUES (" + id + ")");',
    "}",
  ),
  "src/report.ts": lines(
    "declare const db: { query(s: string): unknown };",
    "export function countOrders() {",
    '  db.query("SELECT count(*) FROM orders");',
    '  return db.query("SELECT id FROM orders WHERE big = 1");',
    "}",
  ),
  // A field read and written.
  "py/basket.py": lines(
    "class Basket:",
    "    def __init__(self):",
    "        self.items = []",
    "",
    "    def add(self, v):",
    "        self.items.append(v)",
    "",
    "    def reset(self):",
    "        self.items = []",
  ),
};

let project: string;
let store: Store;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  // Type-based resolution loads the TypeScript compiler and pyright from code-graph's tools folder.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-lookup-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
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
  writeSetting(store, HUMAN, "graph_resolution", "type-based");
  await indexProject(project, store, { rebuild: false });
  dbFile = graphDbPath(project);
  const commit = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project);
  try {
    const areas = [
      upsertArea(db, HUMAN, { name: "core", purpose: "Prices.", include: ["src/core/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: TESTS_AREA, purpose: "The tests.", include: [], exclude: [], symbols: [{ path: "src/core/selftest.ts", qualifiedName: "testPrice" }] }, commit),
    ];
    for (const result of areas) if ("reason" in result) throw new Error(result.reason);
    const at = { repoDir: project, commit };
    const concepts = [
      upsertConcept(db, PLANNER, { name: "pricing", kind: "rule", body: "Prices are rounded.", anchors: [{ path: "src/core/price.ts", qualifiedName: "price" }] }, at),
      upsertConcept(db, PLANNER, { name: "rounding", kind: "rule", body: "Rounding.", anchors: [{ path: "src/core/price.ts", qualifiedName: "round" }] }, at),
    ];
    for (const result of concepts) if (result.concept === null) throw new Error(`concept not written: ${result.missing.join(", ")}`);
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** Asserts lookupSymbolNative answers what lookupSymbol answered for `name` and `file`, and returns the answer. */
function lookupParity(name: string, file?: string): SymbolLookup {
  return frozen.expect(`lookupSymbol ${JSON.stringify([name, file ?? null])}`, lookupSymbolNative(dbFile, BASE_LAYER, name, file));
}

/** The one card of a lookup in parity. */
function cardParity(name: string, file?: string): SymbolCard {
  const { cards } = lookupParity(name, file);
  expect(cards).toHaveLength(1);
  return cards[0]!;
}

describe("lookupSymbol from the Rust addon: a function's card", () => {
  test("callers, importers, callees and tests, a test two hops away and a test function placed in a production file", () => {
    const card = cardParity("price", "src/core/price.ts");
    expect(card.callers.map((r) => r.qualifiedName)).toEqual(expect.arrayContaining(["checkout", "Cart.total", "testPrice"]));
    expect(card.importers.length).toBeGreaterThan(0);
    expect(card.callees.map((c) => c.name)).toEqual(expect.arrayContaining(["round", "spin"]));
    expect(card.tests).toEqual(expect.arrayContaining(["tests/checkout.test.ts", "tests/price.test.ts", "src/core/selftest.ts#testPrice"]));
    expect(card.areas).toContain("core");
    expect(card.codeType).toBe("product");
  });

  test("an own call and an unresolved call with a reason, and the note on unresolved calls", () => {
    const card = cardParity("price", "src/core/price.ts");
    expect(card.callees.find((c) => c.own === 1)).toBeDefined();
    expect(card.callees.find((c) => c.reason !== undefined)).toBeDefined();
    expect(card.calls.unresolved).toBeGreaterThan(0);
    expect(card.callsNote).toBeDefined();
  });

  test("a concept on the symbol, and none of a concept on another symbol of the file", () => {
    expect(cardParity("price", "src/core/price.ts").concepts.map((c) => c.name)).toEqual(["pricing"]);
    expect(cardParity("round").concepts.map((c) => c.name)).toEqual(["rounding"]);
  });

  test("tests at any depth, the same list testsFor gives (#70)", () => {
    // round <- price <- checkout <- tests/checkout.test.ts: three hops, past the card's old two.
    const card = cardParity("round");
    expect(card.tests).toContain("tests/checkout.test.ts");
    expect(card.tests).toEqual(testsForNative(dbFile, BASE_LAYER, ["round"]).tests.map((t) => t.test));
  });

  test("a module's tests, the same list testsFor gives for the file (#70)", () => {
    expect(cardParity("src/core/price.ts").tests).toEqual(testsForNative(dbFile, BASE_LAYER, ["src/core/price.ts"]).tests.map((t) => t.test));
  });

  test("more callers than a card lists", () => {
    const card = cardParity("round");
    expect(card.callers).toHaveLength(CARD_LIST_MAX);
    expect(card.more.callers).toBeGreaterThan(0);
  });

  test("a class method by its qualified name", () => {
    const card = cardParity("Cart.total");
    expect(card.symbol.qualifiedName).toBe("Cart.total");
    expect(card.callees.map((c) => c.name)).toContain("price");
  });
});

describe("lookupSymbol from the Rust addon: a module", () => {
  test("by path and by ./ path, with every concept on its file", () => {
    const card = cardParity("src/core/price.ts");
    expect(card.symbol.kind).toBe("file");
    expect(card.concepts.map((c) => c.name)).toEqual(["pricing", "rounding"]);
    expect(card.importers.length).toBeGreaterThan(0);
    expect(cardParity("./src/core/price.ts")).toEqual(card);
  });
});

describe("lookupSymbol from the Rust addon: many matches and a path", () => {
  test("more symbols of a name than a lookup answers, with an unresolved call naming them", () => {
    const answer = lookupParity("handle");
    expect(answer.cards).toHaveLength(10);
    expect(answer.more).toBe(HANDLERS - 10);
    expect(answer.cards[0]!.unresolved.count).toBeGreaterThan(0);
    expect(answer.cards[0]!.unresolved.sample.length).toBeGreaterThan(0);
  });

  test("a path picks the one defined there; a path with none falls to the nearest names, not the calls", () => {
    expect(cardParity("handle", "src/handlers/h03.ts").symbol.path).toBe("src/handlers/h03.ts");
    const elsewhere = lookupParity("handle", "src/nowhere.ts");
    expect(elsewhere.cards).toEqual([]);
    expect(elsewhere.callsTo).toBeUndefined();
    expect(elsewhere.nearest?.length).toBeGreaterThan(0);
  });
});

describe("lookupSymbol from the Rust addon: may edges, tables, settings and fields", () => {
  test("may edges out of a member call and into a method that fills the member", () => {
    expect(cardParity("go").possibleCallees.length).toBeGreaterThan(0);
    expect(cardParity("FastRunner.run").possibleCallers.length).toBeGreaterThan(0);
  });

  test("a table's readers on the card of its writer", () => {
    expect(cardParity("saveOrder").tableReaders.map((r) => r.qualifiedName)).toContain("countOrders");
  });

  test("a symbol's settings read, a key's readers and a settings file's readers", () => {
    expect(cardParity("readPort").settingsRead.map((r) => r.name)).toEqual(["server.port"]);
    expect(cardParity("server").settingReaders.map((r) => r.qualifiedName)).toEqual(expect.arrayContaining(["readPort", "readHost"]));
    expect(cardParity("config/app.json").settingReaders.length).toBeGreaterThan(0);
  });

  test("a field's readers and writers, and the fields a method reads and writes", () => {
    const field = cardParity("Basket.items");
    expect(field.fieldReaders.map((r) => r.qualifiedName)).toContain("Basket.add");
    expect(field.fieldWriters.map((r) => r.qualifiedName)).toEqual(expect.arrayContaining(["Basket.__init__", "Basket.reset"]));
    expect(cardParity("Basket.add").fieldsRead.map((r) => r.qualifiedName)).toEqual(["Basket.items"]);
    expect(cardParity("Basket.reset").fieldsWritten.map((r) => r.qualifiedName)).toEqual(["Basket.items"]);
  });
});

describe("lookupSymbol from the Rust addon: no symbol of the name", () => {
  test("a name only called answers its calls, a member call by its receiver too", () => {
    const spin = lookupParity("spin");
    expect(spin.cards).toEqual([]);
    expect(spin.callsTo?.total).toBeGreaterThan(0);
    expect(lookupParity("console.log").callsTo?.total).toBeGreaterThan(0);
  });

  test("a name called in two states keys byState in the states' usual order, not the order of its calls", () => {
    const log = lookupParity("log");
    expect(log.cards).toEqual([]);
    const states = log.callsTo?.states.map((s) => s.state);
    expect(states).toEqual(["external", "unresolved"]);
    // The calls, by path and line, come unresolved first (py/notes.py) and external after (src/core/price.ts).
    expect(log.callsTo?.states[1]?.callers[0]?.path).toBe("py/notes.py");
    expect(log.callsTo?.states[0]?.callers.map((c) => c.path)).toContain("src/core/price.ts");
    expect(Object.keys(log.callsTo?.byState ?? {})).toEqual(states ?? []);
  });

  test("a typo answers the nearest names, and a name with neither answers bare", () => {
    expect(lookupParity("pricee").nearest?.map((n) => n.qualifiedName)).toContain("price");
    const none = lookupParity("zzqqxxvv");
    expect(none).toEqual({ cards: [], more: 0 });
  });
});

describe("lookupSymbol from the Rust addon: a name only called and nested code of the name", () => {
  /** The project's own graph, by name alone: no language's tool has a say in what a name stands for. */
  const NAMES: Record<string, string> = {
    ".gitignore": ".code-graph/\n",
    // Classes of the JDK, one constructed and one only a type, and fields whose names differ from them by case.
    "Store.java": lines(
      "import java.io.File;",
      "import java.util.concurrent.Executor;",
      "public class Store {",
      "  private Executor executor;",
      "  private final File file;",
      "  Store(String p) { this.file = new File(p); }",
      "  File child(String n) { return new File(n); }",
      "}",
    ),
    // A field, and calls of a method of the same letters whose receiver has no known type.
    "box.py": lines("class Box:", "    append = None", "", "def one(rows):", "    rows.append(2)", "", "def other(rows):", "    rows.append(3)"),
    "other.py": lines("def more(book):", "    book.mores(1)"),
    // Classes whose full names differ by case from a name that is called and from one that is only read.
    "form.py": lines("class Search:", "    pass", "", "class Request:", "    def form(self):", "        return 1", "", "def page(request, db):", "    db.search(1)", "    return request.form"),
  };
  let dir: string;
  let names: Store;
  let graph: string;
  const lookup = (name: string, file?: string) => lookupSymbolNative(graph, BASE_LAYER, name, file);
  const cardNames = (answer: SymbolLookup) => answer.cards.map((c) => c.symbol.qualifiedName);

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-called-")));
    git(dir, "init", "-q", "-b", "main");
    for (const [file, text] of Object.entries(NAMES)) writeFileSync(path.join(dir, file), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "fixture");
    const opened = openProjectStore(dir, { create: true });
    if (!opened.ok) throw opened.error;
    names = opened.store;
    writeSetting(names, HUMAN, "base_branch", "main");
    writeSetting(names, HUMAN, "graph_resolution", "name-based");
    await indexProject(dir, names, { rebuild: false });
    graph = graphDbPath(dir);
  });

  afterAll(() => {
    names?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("nested code whose ending differs by case answers no lookup by name and is the first of the nearest names", () => {
    const near = (qualifiedName: string) => ({ qualifiedName, kind: "field", path: "Store.java" });
    const field = near("Store.file");
    // Called in these letters, written only as a type and in an import, and written nowhere.
    for (const [name, nested] of [["File", field], ["Executor", near("Store.executor")], ["FILE", field]] as const) {
      for (const file of [undefined, "Store.java"]) {
        const answer = lookup(name, file);
        expect(answer.cards).toEqual([]);
        expect(answer.nearest?.[0]).toEqual(nested);
      }
    }
    const paths = callPathsNative(graph, BASE_LAYER, "FILE", "Store.child");
    const impact = impactNative(graph, BASE_LAYER, "FILE");
    for (const miss of [
      "miss" in impact ? impact.miss : undefined,
      testsForNative(graph, BASE_LAYER, ["FILE"]).misses[0],
      "misses" in paths ? paths.misses[0] : undefined,
    ]) {
      expect(miss?.nearest?.[0]).toEqual(field);
    }
    for (const anchor of ["FILE", "Store.java#FILE"]) {
      const scope = scopeNative(graph, BASE_LAYER, { objective: "", anchors: [anchor] });
      expect(scope.unresolvedAnchors).toEqual([anchor]);
      expect(scope.anchorSuggestions?.[0]?.nearest[0]).toEqual(field);
    }
    expect(unresolvedCallsNative(graph, BASE_LAYER, { name: "File", by: "name" }).groups.every((g) => "name" in g && g.name === "File")).toBe(true);
    expect(symbolLinesNative(lookup("FILE"))).toContain("  field     Store.file  Store.java");
  });

  test("a name that is only called gives its calls, then the nearest names when one is equal but for case", () => {
    const answer = lookup("File");
    expect(answer.callsTo?.total).toBe(2);
    expect(answer.callsTo?.states.flatMap((s) => s.callers.map((c) => c.qualifiedName))).toEqual(["Store.Store", "Store.child"]);
    const text = symbolLinesNative(answer);
    expect(text[0]).toStartWith("No symbol File is defined; the project calls it 2 times (");
    expect(text.slice(text.indexOf("Nearest names:"))[1]).toBe("  field     Store.file  Store.java");
    // Names that only resemble a called one are left out.
    const resembled = lookup("mores");
    expect(resembled.callsTo?.total).toBe(1);
    expect(resembled.nearest).toBeUndefined();
    expect(symbolLinesNative(resembled)).not.toContain("Nearest names:");
  });

  test("a name given with another file gives its calls and the nearest names", () => {
    for (const [name, near] of [["search", "Search"], ["File", "Store.file"], ["mores", "more"]] as const) {
      const answer = lookup(name, "other.py");
      expect(answer.cards).toEqual([]);
      expect(answer.callsTo?.total).toBeGreaterThan(0);
      expect(answer.nearest?.map((n) => n.qualifiedName)).toContain(near);
      if (name !== "mores") expect(answer.nearest?.[0]?.qualifiedName).toBe(near);
      const text = symbolLinesNative(answer);
      const title = text.indexOf("Nearest names:");
      expect(title).toBeGreaterThan(1);
      expect(text.slice(title).join("\n")).toContain(near);
    }
  });

  test("a name with a dot counts a call once, by its whole name or by its member and receiver", () => {
    expect(lookup("db.search").callsTo?.total).toBe(1);
    expect(lookup("rows.append").callsTo?.total).toBe(2);
    expect(lookup("db.append").callsTo).toBeUndefined();
  });

  test("code whose full name differs by case from a called name is given, and beside it the calls", () => {
    for (const file of [undefined, "form.py"]) {
      const answer = lookup("search", file);
      expect(cardNames(answer)).toEqual(["Search"]);
      expect(answer.callsTo?.total).toBe(1);
      expect(answer.callsTo?.states.flatMap((s) => s.callers.map((c) => c.qualifiedName))).toEqual(["page"]);
      const text = symbolLinesNative(answer);
      expect(text[0]).toContain("Search");
      expect(text.findIndex((l) => l.startsWith("The project also calls search 1 time where the graph finds no code for the call ("))).toBeGreaterThan(0);
    }
    expect(impactNative(graph, BASE_LAYER, "search").symbol?.qualifiedName).toBe("Search");
  });

  test("code whose full name differs by case from a name that is only read is given alone", () => {
    const answer = lookup("request.form");
    expect(cardNames(answer)).toEqual(["Request.form"]);
    expect(answer.callsTo).toBeUndefined();
    expect(impactNative(graph, BASE_LAYER, "request.form").symbol?.qualifiedName).toBe("Request.form");
  });

  test("nested code of exactly the name is given, and beside it the calls that lead to no code", () => {
    for (const file of [undefined, "box.py"]) {
      const answer = lookup("append", file);
      expect(cardNames(answer)).toEqual(["Box.append"]);
      expect(answer.callsTo?.total).toBe(2);
      expect(answer.callsTo?.states.flatMap((s) => s.callers.map((c) => c.qualifiedName))).toEqual(["one", "other"]);
      const text = symbolLinesNative(answer);
      const calls = text.findIndex((l) => l.startsWith("The project also calls append 2 times where the graph finds no code for the call ("));
      expect(text[0]).toContain("Box.append");
      expect(calls).toBeGreaterThan(0);
      expect(text.join("\n")).not.toContain("No symbol append");
    }
    // Its full name names it alone.
    expect(cardNames(lookup("Box.append"))).toEqual(["Box.append"]);
    expect(lookup("Box.append").callsTo).toBeUndefined();
  });

  test("a name no code has and nothing calls has neither", () => {
    const answer = lookup("chil");
    expect(answer.cards).toEqual([]);
    expect(answer.callsTo).toBeUndefined();
    expect(answer.nearest?.map((n) => n.qualifiedName)).toContain("Store.child");
  });
});
