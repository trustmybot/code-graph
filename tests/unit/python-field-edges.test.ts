// Field edges for Python (CODE_GRAPH.md, "Edges on proof"): a read or a write of a field links the
// symbol that owns the access, as it owns a call, to the field node, only when the object's class is
// proven. A write is an assignment's target, an augmented assignment's or what `del` deletes; any
// other access is a read, `self.items.append(v)` and `self.d[k] = v` among them. A method call and a
// method are never a field; a property's access is, in type-based resolution, a call to its accessor.
// The fixture is a small program of its own; each expectation is read off Python's attribute rules,
// not off the graph's output. Each access is found by the comment on its line.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { lookupSymbol, type SymbolCard } from "../../src/lookups.ts";
import { dependencyFolder, installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(60_000);

/** Type-based tests need the pinned pyright, a development dependency; they skip without it. */
const NO_PYRIGHT = !existsSync(path.join(dependencyFolder("pyright"), "package.json"));
if (NO_PYRIGHT) console.warn("skipped: the type-based tests of python-field-edges.test.ts: pyright is not installed");

const lines = (...l: string[]) => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "shop/models.py": lines(
    "class Cart:",
    "    discount = 0",
    "",
    "    def __init__(self):",
    "        self.items = []",
    "        self.count = 0",
    "        self.d = {}",
    "        self.cache = None",
    "",
    "    def add(self, v):",
    "        self.items.append(v)  # site:append",
    "        self.d[v] = 1  # site:subscript",
    "        self.count += 1  # site:augmented",
    "        self.save()  # site:save",
    "",
    "    def reset(self):",
    "        self.items = []  # site:assign",
    "        self.count: int = 0  # site:annotated",
    "        self.items, self.count = [], 0  # site:tuple",
    "        del self.cache  # site:del",
    "        return self.count + self.count  # site:twice",
    "",
    "    def save(self):",
    "        return self.total  # site:property",
    "",
    "    @property",
    "    def total(self):",
    "        return len(self.items)  # site:in-property",
    "",
    "",
    "class Shelf:",
    "    def __init__(self):",
    "        self.items = []",
    "",
    "",
    "class Special(Cart):",
    "    def peek(self):",
    "        return self.items  # site:inherited",
    "",
    "",
    "def checkout(cart: Cart, other):",
    "    n = len(cart.items)  # site:annotated-param",
    "    m = other.items  # site:unproven",
    "    return Cart.discount  # site:class-name",
  ),
};

const lineOf = (marker: string): number => {
  const line = FILES["shop/models.py"]!.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`)) + 1;
  if (line === 0) throw new Error(`no line marked # site:${marker}`);
  return line;
};

type EdgeRow = { src: string; kind: string; dst: string; line: number; strategy: string };

let project: string;
let bin: string;
let gitOnly: string;

beforeAll(async () => {
  if (!NO_PYRIGHT) await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-field-edges-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-field-edges-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-field-edges-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with no packages.
  const python = path.join(bin, "python3");
  writeFileSync(python, `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(python, 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
});

afterAll(() => {
  restoreEnv();
  for (const dir of [project, bin, gitOnly]) if (dir) rmSync(dir, { recursive: true, force: true });
});

async function built(strategy: "name-based" | "type-based"): Promise<{ db: Database; edges: EdgeRow[] }> {
  const db = openGraphDb(project, null);
  const sha = git(project, "rev-parse", "HEAD");
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy });
  if (strategy === "type-based") expect(stats.strategyNote).toBeNull();
  const edges = db
    .query(
      `SELECT s.qualified_name AS src, e.kind, d.qualified_name AS dst, e.line, e.strategy FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = 'b' AND s.path = 'shop/models.py' ORDER BY e.line, e.kind, d.qualified_name`,
    )
    .all() as EdgeRow[];
  return { db, edges };
}

const fieldEdges = (edges: readonly EdgeRow[], line: number) => edges.filter((e) => e.line === line && (e.kind === "reads_field" || e.kind === "writes_field")).map((e) => `${e.src} ${e.kind} ${e.dst}`);

function cardOf(db: Database, name: string): SymbolCard {
  const [card] = lookupSymbol(db, "b", name, "shop/models.py").cards;
  if (card === undefined) throw new Error(`no card for ${name}`);
  return card;
}

// Both strategies prove what they share: `self`, a class's own name, and a field a parent holds.
for (const strategy of ["name-based", "type-based"] as const) {
  describe.skipIf(strategy === "type-based" && NO_PYRIGHT)(`${strategy} resolution`, () => {
    let db: Database;
    let edges: EdgeRow[];
    beforeAll(async () => {
      ({ db, edges } = await built(strategy));
    });

    test("an assignment, an augmented assignment, an annotated assignment, a tuple of targets and `del` on self each write the field", () => {
      expect(fieldEdges(edges, lineOf("assign"))).toEqual(["Cart.reset writes_field Cart.items"]);
      expect(fieldEdges(edges, lineOf("augmented"))).toEqual(["Cart.add writes_field Cart.count"]);
      expect(fieldEdges(edges, lineOf("annotated"))).toEqual(["Cart.reset writes_field Cart.count"]);
      expect(fieldEdges(edges, lineOf("tuple"))).toEqual(["Cart.reset writes_field Cart.count", "Cart.reset writes_field Cart.items"]);
      expect(fieldEdges(edges, lineOf("del"))).toEqual(["Cart.reset writes_field Cart.cache"]);
    });

    test("a field's own method called, `self.items.append(v)`, and an item set, `self.d[v] = 1`, read the field and write none", () => {
      expect(fieldEdges(edges, lineOf("append"))).toEqual(["Cart.add reads_field Cart.items"]);
      expect(fieldEdges(edges, lineOf("subscript"))).toEqual(["Cart.add reads_field Cart.d"]);
    });

    test("two reads of one field on one line are one edge", () => {
      expect(fieldEdges(edges, lineOf("twice"))).toEqual(["Cart.reset reads_field Cart.count"]);
    });

    test("a method call on self makes no field edge", () => {
      expect(fieldEdges(edges, lineOf("save"))).toEqual([]);
      expect(edges.filter((e) => e.line === lineOf("save")).map((e) => `${e.kind} ${e.dst}`)).toEqual(["calls Cart.save"]);
    });

    test("a field a parent class holds is reached through self in a subclass", () => {
      expect(fieldEdges(edges, lineOf("inherited"))).toEqual(["Special.peek reads_field Cart.items"]);
    });

    test("an access on the class's own name reaches its class-body field", () => {
      expect(fieldEdges(edges, lineOf("class-name"))).toEqual(["checkout reads_field Cart.discount"]);
    });

    test("an access on an object whose class is not proven makes no edge, and no field of another class of that name is linked", () => {
      expect(fieldEdges(edges, lineOf("unproven"))).toEqual([]);
      expect(edges.some((e) => e.dst === "Shelf.items" && e.src !== "Shelf.__init__")).toBe(false);
    });

    test("a field's card lists its readers and its writers apart", () => {
      const card = cardOf(db, "Cart.items");
      expect(card.fieldReaders.map((r) => [r.qualifiedName, r.lines])).toEqual(
        expect.arrayContaining([
          ["Cart.add", [lineOf("append")]],
          ["Special.peek", [lineOf("inherited")]],
        ]),
      );
      expect(card.fieldWriters.map((r) => [r.qualifiedName, r.lines])).toEqual([
        ["Cart.__init__", [5]],
        ["Cart.reset", [lineOf("assign"), lineOf("tuple")]],
      ]);
      expect(card.fieldReaders.some((r) => r.qualifiedName === "Cart.reset")).toBe(false);
    });

    test("a function's card lists the fields it reads and writes, and none among its callees", () => {
      const card = cardOf(db, "Cart.add");
      expect(card.fieldsRead.map((r) => [r.qualifiedName, r.lines])).toEqual([
        ["Cart.d", [lineOf("subscript")]],
        ["Cart.items", [lineOf("append")]],
      ]);
      expect(card.fieldsWritten.map((r) => [r.qualifiedName, r.lines])).toEqual([["Cart.count", [lineOf("augmented")]]]);
      expect(card.callees.some((c) => c.edge === "reads_field" || c.edge === "writes_field")).toBe(false);
    });

    test("field edges carry the strategy that proved them", () => {
      const fields = edges.filter((e) => e.kind === "reads_field" || e.kind === "writes_field");
      expect(fields.length).toBeGreaterThan(0);
      expect(new Set(fields.map((e) => e.strategy))).toEqual(new Set([strategy]));
    });
  });
}

describe("name-based resolution alone", () => {
  test("an annotated parameter proves no class, and a property's access makes no edge", async () => {
    const { edges } = await built("name-based");
    expect(fieldEdges(edges, lineOf("annotated-param"))).toEqual([]);
    expect(edges.filter((e) => e.line === lineOf("property"))).toEqual([]);
  });
});

describe.skipIf(NO_PYRIGHT)("type-based resolution alone", () => {
  test("an annotated parameter's class is proven by pyright: its field is linked, never another class's field of that name", async () => {
    const { edges } = await built("type-based");
    expect(fieldEdges(edges, lineOf("annotated-param"))).toEqual(["checkout reads_field Cart.items"]);
  });

  test("a property's access is a call to its accessor method, and no field edge", async () => {
    const { edges } = await built("type-based");
    expect(edges.filter((e) => e.line === lineOf("property")).map((e) => `${e.src} ${e.kind} ${e.dst}`)).toEqual(["Cart.save calls Cart.total"]);
  });
});
