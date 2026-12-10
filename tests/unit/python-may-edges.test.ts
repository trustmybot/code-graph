// The first may edges: dispatch to an override, for Python in type-based resolution (CODE_GRAPH.md,
// "Edges on proof"). A method call through a value has a must edge to the method the value's class
// gives; each class of the repo below that class, at any depth, that defines its own method of the
// name gets a may edge, labelled with the call's number of candidates. The fixtures are small programs
// of their own, one per case of the page; each expectation is read off the rule, not off the graph's
// output. The rule alone, apart from pyright, is tested first.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, EXTRACTOR_VERSION } from "../../src/build.ts";
import { dropLayer, GRAPH_SCHEMA_VERSION, graphDbPath, openGraphDb } from "../../src/database/db.ts";
import { CARD_LIST_MAX, callCounts, lookupSymbol, type SymbolCard } from "../../src/lookups.ts";
import { type ClassFacts, classChildren, nameMangled, overridesBelow } from "../../src/languages/python/overrides.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

describe("the override rule, apart from pyright", () => {
  // A: m; B(A); C(B): m; D(C): m; E(A): m; F(B) inherits; G(F): m; H(X) where X is no class of A's line.
  const facts = (parents: number[], methods: Record<string, number[]> = {}): ClassFacts => ({ parents, methods: new Map(Object.entries(methods)) });
  const classes = new Map<number, ClassFacts>([
    [1, facts([], { m: [101] })],
    [2, facts([1])],
    [3, facts([2], { m: [103] })],
    [4, facts([3], { m: [104] })],
    [5, facts([1], { m: [105], __p: [205] })],
    [6, facts([2])],
    [7, facts([6], { m: [107] })],
    [8, facts([], { m: [108] })],
  ]);

  test("every class below the start, at any depth, that defines the name is a candidate; one that only inherits is none", () => {
    expect(overridesBelow(classes, 1, "m", 101).sort()).toEqual([103, 104, 105, 107]);
  });

  test("only classes below the start count: not the start, not its parents, not its siblings", () => {
    expect(overridesBelow(classes, 2, "m", 101).sort()).toEqual([103, 104, 107]);
    expect(overridesBelow(classes, 3, "m", 103)).toEqual([104]);
    expect(overridesBelow(classes, 4, "m", 104)).toEqual([]);
  });

  test("a class whose chain to the start is broken is no candidate", () => {
    expect(overridesBelow(classes, 1, "m", 101)).not.toContain(108);
  });

  test("a name-mangled name has none; a dunder name is not mangled", () => {
    expect(nameMangled("__p")).toBe(true);
    expect(nameMangled("__init__")).toBe(false);
    expect(nameMangled("_p")).toBe(false);
    expect(overridesBelow(classes, 1, "__p", 0)).toEqual([]);
  });

  test("a class reached twice, or a cycle of parents, gives each candidate once and ends", () => {
    const diamond = new Map<number, ClassFacts>([
      [1, facts([3])],
      [2, facts([1])],
      [3, facts([1, 2], { m: [9] })],
    ]);
    expect(overridesBelow(diamond, 1, "m", 0)).toEqual([9]);
    expect(overridesBelow(new Map(), 1, "m", 0)).toEqual([]);
  });

  test("the candidates come in the order the classes are reached, breadth first, the same with a children index built once", () => {
    const children = classChildren(classes);
    expect(children.get(1)).toEqual([2, 5]);
    expect(children.get(2)).toEqual([3, 6]);
    expect(overridesBelow(classes, 1, "m", 101)).toEqual([105, 103, 104, 107]);
    for (const [start, must] of [[1, 101], [2, 101], [3, 103], [4, 104], [8, 108]] as const) {
      expect(overridesBelow(classes, start, "m", must, children)).toEqual(overridesBelow(classes, start, "m", must));
    }
    expect(overridesBelow(classes, 1, "m", 101, children)).toEqual([105, 103, 104, 107]);
    expect(overridesBelow(classes, 1, "__p", 0, children)).toEqual([]);
  });
});

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
let bin: string;
let gitOnly: string;

const lines = (...l: string[]) => `${l.join("\n")}\n`;

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

function commit(files: Record<string, string>): string {
  write({ ".gitignore": ".code-graph/\n", ...files });
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return git(project, "rev-parse", "HEAD");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-may-edges-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-may-edges-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-may-edges-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with no packages.
  const python = path.join(bin, "python3");
  writeFileSync(python, `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(python, 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

/** The doc's example: `Shape.area` overridden by `Circle` and `Square`. */
const SHAPES = lines(
  "class Shape:",
  "    def area(self):",
  "        return 0",
  "",
  "",
  "class Circle(Shape):",
  "    def area(self):",
  "        return 3",
  "",
  "",
  "class Square(Shape):",
  "    def area(self):",
  "        return 4",
  "",
  "",
  "def paint(s: Shape):",
  "    return s.area()",
);

/** Edge cases 1 to 6, each on its own line. */
const VIEWS = lines(
  "from json import dumps",
  "",
  "",
  "class View:",
  "    def render(self):",
  '        return ""',
  "",
  "    def show(self):",
  "        return self.render()",
  "",
  "    def __check(self):",
  "        return True",
  "",
  "    def guard(self):",
  "        return self.__check()",
  "",
  "    @classmethod",
  "    def create(cls):",
  "        return cls.default()",
  "",
  "    @classmethod",
  "    def default(cls):",
  "        return cls()",
  "",
  "",
  "class Page(View):",
  "    def render(self):",
  "        return super().render()",
  "",
  "    def __check(self):",
  "        return False",
  "",
  "    @classmethod",
  "    def default(cls):",
  "        return cls()",
  "",
  "",
  "class Mid(View):",
  "    pass",
  "",
  "",
  "class Leaf(Mid):",
  "    def render(self):",
  '        return "leaf"',
  "",
  "",
  "def make_base():",
  "    return View",
  "",
  "",
  "class Ring(make_base()):",
  "    def render(self):",
  '        return "ring"',
  "",
  "",
  "class Halo(Ring):",
  "    def render(self):",
  '        return "halo"',
  "",
  "",
  "def on_class(v: View):",
  "    return View.render(v)",
  "",
  "",
  "def through_mid(m: Mid):",
  "    return m.render()",
  "",
  "",
  "def unknown(x):",
  "    return x.render()",
  "",
  "",
  "def outside(v: View):",
  "    return dumps(v.show())",
);

/**
 * `self` and `cls` in a method of `Middle`, a class below the method's class `Base`. pyright types
 * `self` as its synthesized Self, bound to `Middle`, and `cls` as the class of that, so `S` is `Middle`:
 * `Low`, below it, is a candidate, and `Other`, beside it, is none. Then receivers that are no name,
 * and receivers pyright types as no single class.
 */
const LAYERS = lines(
  "class Base:",
  "    def step(self):",
  "        return 0",
  "",
  "    @classmethod",
  "    def make(cls):",
  "        return cls()",
  "",
  "",
  "class Other(Base):",
  "    def step(self):",
  "        return 1",
  "",
  "    @classmethod",
  "    def make(cls):",
  "        return cls()",
  "",
  "",
  "class Middle(Base):",
  "    def run(self):",
  "        return self.step()",
  "",
  "    @classmethod",
  "    def build(cls):",
  "        return cls.make()",
  "",
  "",
  "class Low(Middle):",
  "    def step(self):",
  "        return 2",
  "",
  "    @classmethod",
  "    def make(cls):",
  "        return cls()",
  "",
  "",
  "class Side(Base):",
  "    pass",
  "",
  "",
  "def make_middle() -> Middle:",
  "    return Middle()",
  "",
  "",
  "def through_call():",
  "    return make_middle().step()",
  "",
  "",
  "def through_index(ms: list[Middle]):",
  "    return ms[0].step()",
  "",
  "",
  "def through_union(v: Middle | Side):",
  "    return v.step()",
);

/** The classes of the fixtures and their parents, read off the source by hand: `Ring`'s parent is a call, so it has none the rule can read. */
const PARENTS: Readonly<Record<string, readonly string[]>> = {
  Shape: [],
  Circle: ["Shape"],
  Square: ["Shape"],
  View: [],
  Page: ["View"],
  Mid: ["View"],
  Leaf: ["Mid"],
  Ring: [],
  Halo: ["Ring"],
  Base: [],
  Other: ["Base"],
  Middle: ["Base"],
  Low: ["Middle"],
  Side: ["Base"],
};

/** The value's class at a call site where it is not the class of the must edge's method, by the call's owner, read off the source. */
const VALUE_CLASS: Readonly<Record<string, string>> = {
  "views.py:through_mid": "Mid",
  "layers.py:Middle.run": "Middle",
  "layers.py:Middle.build": "Middle",
  "layers.py:through_call": "Middle",
  "layers.py:through_index": "Middle",
};

const below = (cls: string, start: string): boolean => (PARENTS[cls] ?? []).some((p) => p === start || below(p, start));

type MayRow = { src: string; line: number; must: string; dst: string; dst_kind: string; dst_parent: string | null; dst_parent_kind: string | null; candidates: number; rule: string };

/** Every may edge of the layer, with its call's must edge target. */
function mayRows(db: Database, layer: string): MayRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, m.line, t.qualified_name AS must, d.qualified_name AS dst, d.kind AS dst_kind,
              p.qualified_name AS dst_parent, p.kind AS dst_parent_kind, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id LEFT JOIN symbols p ON p.id = d.parent_id
       LEFT JOIN edges e ON e.layer = m.layer AND e.src_id = m.src_id AND e.pos = m.pos AND e.call_state IS NOT NULL
       LEFT JOIN symbols t ON t.id = e.dst_id
       WHERE m.layer = ? ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all(layer) as MayRow[];
}

const FILES = { "shapes.py": SHAPES, "views.py": VIEWS, "layers.py": LAYERS };

async function typeBased(files: Record<string, string> = FILES) {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  return { db, sha, rows: mayRows(db, "b") };
}

/** The may edges of the call on a line of a function, as `target (candidates)`. */
const at = (rows: MayRow[], src: string, line: number): string[] => rows.filter((r) => r.src === src && r.line === line).map((r) => `${r.dst} (${r.candidates})`);

describe("may edges to overrides, Python, type-based resolution", () => {
  test("the doc's example and edge cases 1 to 6 hold in may_edges", async () => {
    const { db, rows } = await typeBased();
    // The example: may edges to Circle.area and Square.area, each 1 of 2.
    expect(at(rows, "shapes.py:paint", 17)).toEqual(["Circle.area (2)", "Square.area (2)"]);
    // Edge case 1: self.render() in View: each override below View that defines it, Mid inherits and is none, Leaf below Mid is one.
    expect(at(rows, "views.py:View.show", 9)).toEqual(["Leaf.render (2)", "Page.render (2)"]);
    // A classmethod's cls is a value too.
    expect(at(rows, "views.py:View.create", 19)).toEqual(["Page.default (1)"]);
    // Edge case 2: super().render() and View.render(v) are not picked by the value's class.
    expect(at(rows, "views.py:Page.render", 28)).toEqual([]);
    expect(at(rows, "views.py:on_class", 62)).toEqual([]);
    // Edge case 3: a name-mangled method.
    expect(at(rows, "views.py:View.guard", 15)).toEqual([]);
    // Edge case 4: Ring's parent is a call, so neither Ring nor Halo below it is a candidate anywhere.
    expect(rows.filter((r) => r.dst.startsWith("Ring.") || r.dst.startsWith("Halo."))).toEqual([]);
    // Edge case 5, and the value's class: m is a Mid, which inherits render; only Leaf below it defines one.
    expect(at(rows, "views.py:through_mid", 66)).toEqual(["Leaf.render (1)"]);
    // Edge case 6: an unresolved call and an external call get none.
    expect(at(rows, "views.py:unknown", 70)).toEqual([]);
    expect(at(rows, "views.py:outside", 74)).toEqual([]);
    // self and cls in a method of Middle: pyright types them as Middle, so only Low below it is a candidate, not Other beside it.
    expect(at(rows, "layers.py:Middle.run", 21)).toEqual(["Low.step (1)"]);
    expect(at(rows, "layers.py:Middle.build", 25)).toEqual(["Low.make (1)"]);
    // A receiver that is no name: a call's value and an item, each a Middle, which inherits step.
    expect(at(rows, "layers.py:through_call", 46)).toEqual(["Low.step (1)"]);
    expect(at(rows, "layers.py:through_index", 50)).toEqual(["Low.step (1)"]);
    // A receiver typed as a union is no single class: S is the method's class, Base.
    expect(at(rows, "layers.py:through_union", 54)).toEqual(["Low.step (2)", "Other.step (2)"]);
    // Every row is the rule's.
    expect(new Set(rows.map((r) => r.rule))).toEqual(new Set(["override"]));
    db.close();
  });

  test("a receiver typed as a class outside the repo is counted below the method's class", async () => {
    // A package outside the repo, on the stand-in Python's import path, whose class inherits Middle.step.
    const packages = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-may-edges-packages-")));
    try {
      writeFileSync(path.join(packages, "ext.py"), lines("from layers import Middle", "", "", "class Ext(Middle):", "    pass"));
      writeFileSync(path.join(bin, "python3"), `#!/bin/sh\necho '${JSON.stringify({ path: [packages], prefix: "/fake/prefix" })}'\n`);
      const uses = lines("from ext import Ext", "", "", "def outside_class(e: Ext):", "    return e.step()");
      const { db, rows } = await typeBased({ ...FILES, "uses.py": uses });
      expect(at(rows, "uses.py:outside_class", 5)).toEqual(["Low.step (2)", "Other.step (2)"]);
      db.close();
    } finally {
      rmSync(packages, { recursive: true, force: true });
    }
  });

  test("an unresolved or external call keeps its state and gets no may edge; a may edge stands only beside a must edge", async () => {
    const { db } = await typeBased();
    const states = db
      .query(
        `SELECT e.line, e.dst_name, e.call_state, (SELECT COUNT(*) FROM may_edges m WHERE m.layer = e.layer AND m.src_id = e.src_id AND m.pos = e.pos) AS may
         FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND e.call_state IS NOT NULL AND s.path = 'views.py' AND e.line IN (70, 74)`,
      )
      .all() as { line: number; dst_name: string; call_state: string; may: number }[];
    expect(states.find((s) => s.dst_name === "render")).toMatchObject({ call_state: "unresolved", may: 0 });
    expect(states.find((s) => s.dst_name === "dumps")).toMatchObject({ call_state: "external", may: 0 });
    // Every may edge's call site has a resolved must edge at the same place.
    const orphans = db
      .query(
        `SELECT COUNT(*) AS n FROM may_edges m WHERE m.layer = 'b' AND NOT EXISTS
           (SELECT 1 FROM edges e WHERE e.layer = m.layer AND e.src_id = m.src_id AND e.pos = m.pos AND e.call_state = 'resolved' AND e.dst_id IS NOT NULL)`,
      )
      .get() as { n: number };
    expect(orphans.n).toBe(0);
    db.close();
  });

  test("every may edge's target is a method of the call's name defined directly in a class below the value's class", async () => {
    const { db, rows } = await typeBased();
    expect(rows.length).toBeGreaterThan(0);
    const unlicensed = rows.filter((r) => {
      const name = r.must.slice(r.must.lastIndexOf(".") + 1);
      const mustClass = r.must.slice(0, r.must.lastIndexOf("."));
      const start = VALUE_CLASS[r.src] ?? mustClass;
      const ownName = r.dst.slice(r.dst.lastIndexOf(".") + 1);
      return r.dst_kind !== "method" || ownName !== name || r.dst_parent_kind !== "type" || r.dst_parent === null || !below(r.dst_parent, start);
    });
    expect(unlicensed).toEqual([]);
    // Each call's candidates count is its number of may edges.
    const bySite = new Map<string, MayRow[]>();
    for (const r of rows) bySite.set(`${r.src}:${r.line}`, [...(bySite.get(`${r.src}:${r.line}`) ?? []), r]);
    for (const site of bySite.values()) for (const r of site) expect(r.candidates).toBe(site.length);
    db.close();
  });

  test("the must edges, the call-state counts and the lookups' answers are the same with and without the may edges", async () => {
    const { db } = await typeBased();
    const symbols = db.query("SELECT id, name, path FROM symbols WHERE layer = 'b' ORDER BY id").all() as { id: number; name: string; path: string }[];
    const cardsNow = () => symbols.flatMap((s) => lookupSymbol(db, "b", s.name, s.path || undefined).cards);
    // Every field of a card but the may lists and their counts.
    const mustOnly = ({ mayCallers: _callers, mayCallees: _callees, more: { mayCallers: _moreCallers, mayCallees: _moreCallees, ...more }, ...card }: SymbolCard) => ({ ...card, more });
    const snapshot = () => {
      const edges = db.query("SELECT src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy FROM edges WHERE layer = 'b' ORDER BY rowid").all();
      const counts = symbols.map((s) => callCounts(db, s.id));
      return { edges, counts, cards: cardsNow().map(mustOnly) };
    };
    expect((db.query("SELECT COUNT(*) AS n FROM may_edges WHERE layer = 'b'").get() as { n: number }).n).toBeGreaterThan(0);
    const withMay = snapshot();
    expect(cardsNow().some((c) => c.mayCallers.length > 0 || c.mayCallees.length > 0)).toBe(true);
    db.run("DELETE FROM may_edges");
    expect(snapshot()).toEqual(withMay);
    // With no may edges, a card's may lists are empty and counted zero.
    for (const card of cardsNow()) expect([card.mayCallers, card.mayCallees, card.more.mayCallers, card.more.mayCallees]).toEqual([[], [], 0, 0]);
    db.close();
  });

  test("the card of an override lists each call site's may edge under mayCallers, and the caller's card the same edges under mayCallees", async () => {
    const { db } = await typeBased();
    const card = (name: string, file: string) => lookupSymbol(db, "b", name, file).cards[0]!;
    const may = (qualifiedName: string, file: string, lines: number[], candidates: number) => ({
      qualifiedName,
      kind: qualifiedName.includes(".") ? "method" : "function",
      path: file,
      lines,
      moreLines: 0,
      edge: "calls",
      rule: "override",
      candidates,
      label: `may, 1 of ${candidates}`,
    });
    const circle = card("Circle.area", "shapes.py");
    expect(circle.mayCallers).toEqual([may("paint", "shapes.py", [17], 2)]);
    expect(circle.more.mayCallers).toBe(0);
    const paint = card("paint", "shapes.py");
    expect(paint.mayCallees).toEqual([may("Circle.area", "shapes.py", [17], 2), may("Square.area", "shapes.py", [17], 2)]);
    // The must edge stays where it was: paint calls Shape.area, and the may edges are no callers of the overrides.
    expect(paint.callees.map((c) => c.target?.qualifiedName)).toEqual(["Shape.area"]);
    expect(circle.callers).toEqual([]);
    // Each call site with its own N: Low.step is 1 of 1 from three callers and 1 of 2 from the union.
    expect(card("Low.step", "layers.py").mayCallers).toEqual([
      may("Middle.run", "layers.py", [21], 1),
      may("through_call", "layers.py", [46], 1),
      may("through_index", "layers.py", [50], 1),
      may("through_union", "layers.py", [54], 2),
    ]);
    db.close();
  });

  test("one caller whose call sites have different N gives one row per N; a file's card lists may callers of its symbols from other files", async () => {
    const mixed = lines("from layers import Middle, Side", "", "", "def both(m: Middle, v: Middle | Side):", "    m.step()", "    v.step()", "    return m.step()");
    const { db } = await typeBased({ ...FILES, "mixed.py": mixed });
    const fromBoth = lookupSymbol(db, "b", "Low.step", "layers.py").cards[0]!.mayCallers.filter((r) => r.qualifiedName === "both");
    expect(fromBoth.map((r) => [r.lines, r.label])).toEqual([
      [[5, 7], "may, 1 of 1"],
      [[6], "may, 1 of 2"],
    ]);
    const both = lookupSymbol(db, "b", "both", "mixed.py").cards[0]!;
    expect(both.mayCallees.map((r) => [r.qualifiedName, r.lines, r.label])).toEqual([
      ["Low.step", [5, 7], "may, 1 of 1"],
      ["Low.step", [6], "may, 1 of 2"],
      ["Other.step", [6], "may, 1 of 2"],
    ]);
    // The file layers.py: its may callers come from other files only, as its callers do.
    const module = lookupSymbol(db, "b", "layers.py").cards[0]!;
    expect(module.mayCallers.map((r) => `${r.path}:${r.qualifiedName} ${r.label}`)).toEqual(["mixed.py:both may, 1 of 1", "mixed.py:both may, 1 of 2"]);
    db.close();
  });

  test("more may callers than the card's list limit give the limit and count the rest in more", async () => {
    const extra = 5;
    const callers = lines(
      "from shapes import Shape",
      ...Array.from({ length: CARD_LIST_MAX + extra }, (_, i) => `\n\ndef caller${i}(s: Shape):\n    return s.area()`),
    );
    const { db } = await typeBased({ "shapes.py": SHAPES, "callers.py": callers });
    const circle = lookupSymbol(db, "b", "Circle.area", "shapes.py").cards[0]!;
    expect(circle.mayCallers).toHaveLength(CARD_LIST_MAX);
    expect(new Set(circle.mayCallers.map((r) => `${r.path}:${r.qualifiedName}`)).size).toBe(CARD_LIST_MAX);
    // paint in shapes.py and the callers in callers.py, one row each.
    expect(circle.more.mayCallers).toBe(CARD_LIST_MAX + extra + 1 - CARD_LIST_MAX);
    expect(circle.callers).toEqual([]);
    expect(circle.more.callers).toBe(0);
    db.close();
  });

  test("rebuilding or dropping a layer leaves no may edge of the old layer", async () => {
    const { db, sha, rows } = await typeBased();
    expect(rows.length).toBeGreaterThan(0);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    expect(mayRows(db, "b")).toEqual(rows);
    // Every may edge names symbols of the layer as it is now.
    const stale = db.query("SELECT COUNT(*) AS n FROM may_edges m WHERE NOT EXISTS (SELECT 1 FROM symbols s WHERE s.id = m.src_id AND s.layer = m.layer) OR NOT EXISTS (SELECT 1 FROM symbols s WHERE s.id = m.dst_id AND s.layer = m.layer)").get() as { n: number };
    expect(stale.n).toBe(0);
    // Name-based resolution makes no may edges, so a rebuild by it leaves none.
    await buildLayer(db, project, sha, "b", { force: true, strategy: "name-based" });
    expect(mayRows(db, "b")).toEqual([]);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    expect(mayRows(db, "b").length).toBe(rows.length);
    dropLayer(db, "b");
    expect((db.query("SELECT COUNT(*) AS n FROM may_edges").get() as { n: number }).n).toBe(0);
    db.close();
  });
});

describe("graph schema 19", () => {
  test("a graph at schema 18 opens at 19 with the may_edges table, and its layers are marked for rebuild", () => {
    const fresh = openGraphDb(project, null);
    fresh.close();
    // The file as schema 18 left it: no may_edges table, and a layer built by the extractor of its time.
    const old = new Database(graphDbPath(project, null));
    old.run("DROP TABLE may_edges");
    old.run(
      "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES ('base', 'abc', ?, '2026-01-01T00:00:00Z', 0, 0, 0, 0)",
      [EXTRACTOR_VERSION],
    );
    old.run("PRAGMA user_version = 18");
    old.close();
    const db = openGraphDb(project, null);
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(GRAPH_SCHEMA_VERSION);
    expect(GRAPH_SCHEMA_VERSION).toBeGreaterThanOrEqual(19);
    const columns = (db.query("SELECT name, \"notnull\" AS required FROM pragma_table_info('may_edges') ORDER BY cid").all() as { name: string; required: number }[]).map((c) => `${c.name}${c.required ? "!" : ""}`);
    expect(columns).toEqual(["layer!", "src_id!", "dst_id!", "kind!", "line", "pos", "candidates!", "rule!"]);
    expect((db.query("SELECT extractor FROM layers WHERE layer = 'base'").get() as { extractor: number }).extractor).toBe(0);
    db.close();
  });
});
