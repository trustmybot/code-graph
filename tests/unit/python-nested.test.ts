// Every Python function and class is a node wherever it is declared (CODE_GRAPH.md, "Every function";
// trustmybot/tmb#141): a def or an async def nested in a function or a method, a method of a class
// declared anywhere, a class nested in a function or a class, and a lambda, which is unnamed. Each
// node is held by what holds it, and a call belongs to the innermost def or lambda whose body runs
// it: a default value is evaluated where the def is written. Two nested functions of one name stay
// two nodes, and a lookup names the nearest named function for a call made in a lambda. Name-based
// resolution resolves a call of a nested def or class by where its name is bound. Every expectation is read
// off those rules, not off the graph.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractFile, loadParsers, type Parsers } from "../fixtures/d1/extract-native.ts";
import { git } from "../lib/git.ts";
import type { Database } from "bun:sqlite";
import { buildLayer, lookupSymbol, openGraphDb } from "../../src/index.ts";

/** The named nodes called `name` in `layer`, by their own or qualified name. */
const symbolsNamed = (db: Database, layer: string, name: string): { start_line: number | null }[] =>
  db
    .query("SELECT start_line FROM symbols WHERE layer = ? AND kind <> 'file' AND unnamed = 0 AND (qualified_name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE)")
    .all(layer, name, name) as { start_line: number | null }[];

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["python"]);
});

const PY = [
  "import os", // 1
  "", // 2
  "def outer():", // 3
  "    def helper():", // 4
  "        return os.getcwd()", // 5: helper's
  "    async def later():", // 6
  "        return helper()", // 7: later's
  "    return helper()", // 8: outer's
  "", // 9
  "def build():", // 10
  "    class Box:", // 11
  "        size = len([])", // 12: the class body's, so Box's
  "        def open(self):", // 13
  "            return self.lid()", // 14: Box.open's
  "        def lid(self):", // 15
  "            return 1", // 16
  "    return Box().open()", // 17: build's
  "", // 18
  "class Shelf:", // 19
  "    class Slot:", // 20
  "        def fit(self):", // 21
  "            return self.lock()", // 22: Shelf.Slot.fit's
  "        def lock(self):", // 23
  "            return 2", // 24
  "    def put(self):", // 25
  "        return sorted([], key=lambda v: rank(v))", // 26: sorted is put's, rank the lambda's
  "", // 27
  "def rank(v):", // 28
  "    return v", // 29
  "", // 30
  "def first():", // 31
  "    def step():", // 32
  "        return 1", // 33
  "    return step()", // 34
  "", // 35
  "def second():", // 36
  "    def step():", // 37
  "        return 2", // 38
  "    return step()", // 39
  "", // 40
  "def defaults():", // 41
  "    def inner(n=rank(0)):", // 42: rank is defaults', where the def is written
  "        return n", // 43
  "    return inner", // 44
  "", // 45
  "pick = lambda xs: max(xs)", // 46: max is the lambda's
  "", // 47
  "def step():", // 48
  "    return 0", // 49
  "", // 50
  "def far():", // 51
  "    def step():", // 52
  "        return 3", // 53
  "    def run():", // 54
  "        global step", // 55
  "        return step()", // 56: the module's step, not far's
  "    return run", // 57
  "",
].join("\n");

type Row = { kind: string; name: string; lines: [number, number]; parent: string | null; unnamed: boolean; owner: string | null };

function extracted() {
  const ex = extractFile(parsers, "nest.py", "python", PY);
  const label = (i: number | undefined): string | null => {
    if (i === undefined) return null;
    const s = ex.symbols[i]!;
    return s.kind === "file" ? "(file)" : `${s.qualified_name}@${s.start_line}`;
  };
  const rows: Row[] = ex.symbols.map((s) => ({
    kind: s.kind,
    name: s.qualified_name,
    lines: [s.start_line, s.end_line],
    parent: label(s.parent),
    unnamed: s.unnamed === 1,
    owner: label(s.owner),
  }));
  const at = (name: string, line: number): Row => {
    const found = rows.filter((r) => r.name === name && r.lines[0] === line);
    if (found.length !== 1) throw new Error(`${found.length} symbols ${name} at line ${line}: ${JSON.stringify(rows)}`);
    return found[0]!;
  };
  const callsOf = (line: number): Record<string, string> =>
    Object.fromEntries(ex.edges.filter((e) => e.line === line && (e.kind === "calls" || e.kind === "instantiates")).map((e) => [e.dst_name, label(e.src)!]));
  return { rows, at, callsOf };
}

describe("every Python def, async def, class and lambda is a node wherever it is declared", () => {
  test("a def and an async def nested in a function are functions held by it", () => {
    const { at } = extracted();
    expect(at("helper", 4)).toMatchObject({ kind: "function", lines: [4, 5], parent: "outer@3", unnamed: false });
    expect(at("later", 6)).toMatchObject({ kind: "function", lines: [6, 7], parent: "outer@3", unnamed: false });
  });

  test("a class in a function is a type held by it, and its defs are its methods", () => {
    const { at } = extracted();
    expect(at("Box", 11)).toMatchObject({ kind: "type", lines: [11, 16], parent: "build@10" });
    expect(at("Box.open", 13)).toMatchObject({ kind: "method", lines: [13, 14], parent: "Box@11" });
    expect(at("Box.lid", 15)).toMatchObject({ kind: "method", lines: [15, 16], parent: "Box@11" });
  });

  test("a class in a class is a type named through it, and its defs are its methods", () => {
    const { at } = extracted();
    expect(at("Shelf.Slot", 20)).toMatchObject({ kind: "type", lines: [20, 24], parent: "Shelf@19" });
    expect(at("Shelf.Slot.fit", 21)).toMatchObject({ kind: "method", lines: [21, 22], parent: "Shelf.Slot@20" });
    expect(at("Shelf.put", 25)).toMatchObject({ kind: "method", parent: "Shelf@19" });
  });

  test("a lambda is an unnamed function, held by what holds it and owned by the nearest named node", () => {
    const { rows } = extracted();
    const lambdas = rows.filter((r) => r.unnamed);
    expect(lambdas).toEqual([
      { kind: "function", name: "callback of `sorted`", lines: [26, 26], parent: "Shelf.put@25", unnamed: true, owner: "Shelf.put@25" },
      { kind: "function", name: "function at line 46", lines: [46, 46], parent: "(file)", unnamed: true, owner: "pick@46" },
    ]);
  });

  test("a call belongs to the innermost def or lambda whose body runs it", () => {
    const { callsOf } = extracted();
    expect(callsOf(5)).toEqual({ getcwd: "helper@4" });
    expect(callsOf(7)).toEqual({ helper: "later@6" });
    expect(callsOf(8)).toEqual({ helper: "outer@3" });
    expect(callsOf(12)).toEqual({ len: "Box@11" });
    expect(callsOf(14)).toEqual({ lid: "Box.open@13" });
    expect(callsOf(17)).toEqual({ Box: "build@10", open: "build@10" });
    expect(callsOf(22)).toEqual({ lock: "Shelf.Slot.fit@21" });
    expect(callsOf(26)).toEqual({ sorted: "Shelf.put@25", rank: "callback of `sorted`@26" });
    expect(callsOf(46)).toEqual({ max: "function at line 46@46" });
  });

  test("a default value is evaluated where the def is written: its call belongs to the code around it", () => {
    const { at, callsOf } = extracted();
    expect(at("inner", 42)).toMatchObject({ kind: "function", parent: "defaults@41" });
    expect(callsOf(42)).toEqual({ rank: "defaults@41" });
  });

  test("two nested functions of one name in one file are two nodes, each held by its own function", () => {
    const { rows } = extracted();
    const steps = rows.filter((r) => r.name === "step").map((r) => [r.lines[0], r.parent]);
    expect(steps).toEqual([
      [32, "first@31"],
      [37, "second@36"],
      [48, "(file)"],
      [52, "far@51"],
    ]);
  });

  test("a local that is no def, class or lambda is no node", () => {
    const { rows } = extracted();
    expect(rows.filter((r) => r.name === "n" || r.name === "v" || r.name === "xs")).toEqual([]);
  });
});

describe("name-based resolution resolves a call of a nested def or class by where its name is bound", () => {
  let project: string;
  beforeEach(() => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-nested-")));
    git(project, "init", "-q", "-b", "main");
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  async function nameBased() {
    for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", "nest.py": PY })) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      writeFileSync(path.join(project, file), text);
    }
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "first");
    const sha = git(project, "rev-parse", "HEAD");
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
    const edges = db
      .query(
        `SELECT s.qualified_name AS src, e.dst_name AS name, e.line AS line, d.qualified_name AS dst, d.start_line AS dst_start
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'a' AND e.call_state IS NOT NULL`,
      )
      .all() as { src: string; name: string; line: number; dst: string | null; dst_start: number | null }[];
    const edgeAt = (name: string, line: number): string | null => {
      const found = edges.filter((l) => l.name === name && l.line === line);
      if (found.length !== 1) throw new Error(`${found.length} calls of ${name} on line ${line}`);
      return found[0]!.dst === null ? null : `${found[0]!.dst}@${found[0]!.dst_start}`;
    };
    return { db, edgeAt };
  }

  test("a call of a def nested in the function around it resolves to that def, and each same-named one to its own", async () => {
    const { db, edgeAt } = await nameBased();
    try {
      expect(edgeAt("helper", 8)).toBe("helper@4");
      expect(edgeAt("helper", 7)).toBe("helper@4");
      expect(edgeAt("step", 34)).toBe("step@32");
      expect(edgeAt("step", 39)).toBe("step@37");
    } finally {
      db.close();
    }
  });

  test("a call of a class declared in the function around it resolves to that class", async () => {
    const { db, edgeAt } = await nameBased();
    try {
      expect(edgeAt("Box", 17)).toBe("Box@11");
    } finally {
      db.close();
    }
  });

  test("a method called on self in a class nested in a class resolves to its method", async () => {
    const { db, edgeAt } = await nameBased();
    try {
      expect(edgeAt("lock", 22)).toBe("Shelf.Slot.lock@23");
    } finally {
      db.close();
    }
  });

  test("a name a nested function declares global is the module's, never the nested def of that name", async () => {
    const { db, edgeAt } = await nameBased();
    try {
      expect(edgeAt("step", 56)).toBe("step@48");
    } finally {
      db.close();
    }
  });

  test("lookups leave the lambda out and name the nearest named function for a call made in it", async () => {
    const { db } = await nameBased();
    try {
      expect(symbolsNamed(db, "a", "step").map((r) => r.start_line).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([32, 37, 48, 52]);
      expect(symbolsNamed(db, "a", "callback of `sorted`")).toEqual([]);
      const rank = lookupSymbol(db, "a", "rank").cards[0]!;
      expect(rank.callers.map((c) => c.qualifiedName).sort()).toEqual(["Shelf.put", "defaults"]);
    } finally {
      db.close();
    }
  });
});
