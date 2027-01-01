// Go's field edges (CODE_GRAPH.md, "Edges on proof"): a read or a write of a struct's field links the
// symbol that owns the access, as it owns a call, to the field's node, when the field is proven. A write
// is an assignment's target, `x.f += 1` among them, what `++` or `--` steps, and a key of a struct's
// composite literal; any other access is a read, `&c.count` and `c.slots[0] = v` among them. By name that
// is `v.x` on a method's own receiver and the keys of `T{x: v}`; with go/types any selector. A promoted
// field is the embedded struct's (Go spec, "Selectors", "Struct types"). Each access is found by the
// comment on its line, and what is expected is written by hand from the language's rules.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, lookupSymbol, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(120_000);

const goFound = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
if (!goFound) console.warn("skipped: the type-based tests of go-field-edges.test.ts: no go on PATH");

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "go.mod": "module ex.com/shop\n\ngo 1.21\n",
  "shop/cart.go": `package shop

import "ex.com/shop/geo"

type Cart struct {
	Base
	*geo.Spot
	Items []int
	count int
	slots [3]int
	at    Point
	run   func(int)
}

func (c *Cart) Add(v int) {
	c.count += v // site:compound
	(*c).count++ // site:step
	c.slots[0] = v // site:element
	c.at.x = 1 // site:nested
	c.Items = append(c.Items, c.count) // site:assigned
	for _, c.count = range c.Items { // site:range
	}
	c.total = 2 // site:promoted
	c.X = 3 // site:promoted-package
	c.Base.total = 4 // site:embedded
	c.run(v) // site:called
	p := &c.count // site:address
	_ = p
}

func (c *Cart) Shadow() int {
	{
		c := tally()
		return c.count // site:shadowed
	}
}

func (c *Cart) Later() func() int {
	return func() int { return c.count } // site:literal
}

func over(c *Cart) int {
	return c.count // site:parameter
}

func build() *Cart {
	return &Cart{Items: nil, count: 1} // site:keyed
}

func far() *geo.Spot {
	return &geo.Spot{X: 1} // site:keyed-package
}

func list() []Point {
	return []Point{{x: 1}} // site:keyed-elided
}

func unkeyed() Point {
	return Point{1, 2} // site:unkeyed
}

func table() map[string]int {
	count := "a"
	return map[string]int{count: 1} // site:map-key
}
`,
  "shop/base.go": `package shop

type Base struct{ total int }
type Point struct{ x, y int }
type Tally struct{ count int }

func tally() Tally { return Tally{} }

type Box[T any] struct{ v T }

func (b *Box[T]) Get() T {
	return b.v // site:generic
}

func boxed() int {
	b := Box[int]{v: 1} // site:instance-key
	return b.v // site:instance
}
`,
  "shop/left.go": `//go:build ignore

package shop

type Left struct{ n int }

func (l Left) N() int {
	return l.n // site:left-out
}
`,
  "geo/geo.go": "package geo\n\ntype Spot struct{ X, Y int }\n",
  "bad/bad.go": `package bad

type Holds struct {
	Missing
	Known int
}

func (h Holds) A() int {
	return h.Count // site:unknown-embedded
}

func b(m Missing) int {
	return m.Known // site:unknown-type
}
`,
};

/** The line `// site:<name>` ends, and the file it is in. */
function siteOf(name: string): { file: string; line: number } {
  for (const [file, text] of Object.entries(FILES)) {
    const line = text.split("\n").findIndex((l) => l.endsWith(`// site:${name}`)) + 1;
    if (line > 0) return { file, line };
  }
  throw new Error(`no line marked // site:${name}`);
}

let project: string;
let commit: string;

beforeAll(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-field-edges-")));
  commit = gitRepo(project, FILES);
});

afterAll(() => rmSync(project, { recursive: true, force: true }));

type Row = { src: string; kind: string; dst: string; line: number; path: string; strategy: string };

/** The field edges of a build, and its graph. */
async function built(strategy: "name-based" | "type-based"): Promise<{ db: Database; rows: Row[] }> {
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, commit, strategy, { force: true, strategy });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.qualified_name AS src, e.kind, d.qualified_name AS dst, e.line, s.path, e.strategy FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind IN ('reads_field', 'writes_field')`,
    )
    .all(strategy) as Row[];
  return { db, rows };
}

/** The field edges at a marked line, each as `reader reads field` or `writer writes field`, sorted. */
function at(rows: readonly Row[], site: string): string[] {
  const { file, line } = siteOf(site);
  return rows
    .filter((r) => r.path === file && r.line === line)
    .map((r) => `${r.src} ${r.kind === "writes_field" ? "writes" : "reads"} ${r.dst}`)
    .sort();
}

/** What each marked line has by name, and with go/types where that is more. */
const EXPECTED: Record<string, { byName: string[]; typed?: string[] }> = {
  compound: { byName: ["Cart.Add writes Cart.count"] },
  step: { byName: ["Cart.Add writes Cart.count"] },
  element: { byName: ["Cart.Add reads Cart.slots"] },
  nested: { byName: ["Cart.Add reads Cart.at"], typed: ["Cart.Add reads Cart.at", "Cart.Add writes Point.x"] },
  assigned: { byName: ["Cart.Add reads Cart.Items", "Cart.Add reads Cart.count", "Cart.Add writes Cart.Items"] },
  range: { byName: ["Cart.Add reads Cart.Items", "Cart.Add writes Cart.count"] },
  promoted: { byName: ["Cart.Add writes Base.total"] },
  "promoted-package": { byName: ["Cart.Add writes Spot.X"] },
  embedded: { byName: ["Cart.Add reads Cart.Base"], typed: ["Cart.Add reads Cart.Base", "Cart.Add writes Base.total"] },
  address: { byName: ["Cart.Add reads Cart.count"] },
  literal: { byName: [`function at line ${siteOf("literal").line} reads Cart.count`] },
  keyed: { byName: ["build writes Cart.Items", "build writes Cart.count"] },
  "keyed-package": { byName: ["far writes Spot.X"] },
  "keyed-elided": { byName: [], typed: ["list writes Point.x"] },
  generic: { byName: ["Box.Get reads Box.v"] },
  "instance-key": { byName: ["boxed writes Box.v"] },
  instance: { byName: [], typed: ["boxed reads Box.v"] },
  parameter: { byName: [], typed: ["over reads Cart.count"] },
  shadowed: { byName: [], typed: ["Cart.Shadow reads Tally.count"] },
  // The build leaves this file out, so go/types has no answer for it.
  "left-out": { byName: ["Left.N reads Left.n"] },
  // A called field keeps the edges of a call, and a literal with no keys names no field.
  called: { byName: [] },
  unkeyed: { byName: [] },
  "map-key": { byName: [] },
  "unknown-embedded": { byName: [] },
  "unknown-type": { byName: [] },
};

function holds(strategy: "name-based" | "type-based"): void {
  let db: Database;
  let rows: Row[];
  beforeAll(async () => {
    ({ db, rows } = await built(strategy));
  });

  test.each(Object.entries(EXPECTED))("%s", (site, { byName, typed }) => {
    expect(at(rows, site)).toEqual(strategy === "type-based" ? (typed ?? byName) : byName);
  });

  test("the edges carry the strategy that proved them", () => {
    const left = rows.filter((r) => r.path === "shop/left.go");
    expect(left.map((r) => r.strategy)).toEqual(["name-based"]);
    expect(new Set(rows.filter((r) => !left.includes(r)).map((r) => r.strategy))).toEqual(new Set([strategy]));
  });

  test("a field's card lists its readers and its writers apart, a promoted field's at the struct that declares it", () => {
    const card = (name: string, file: string) => lookupSymbol(db, strategy, name, file).cards[0]!;
    const lineOf = (site: string): number => siteOf(site).line;
    const byName = (refs: { qualifiedName: string; lines: number[] }[]) => refs.map((r) => [r.qualifiedName, r.lines] as const).sort();
    const count = card("Cart.count", "shop/cart.go");
    const over: [string, number[]][] = strategy === "type-based" ? [["over", [lineOf("parameter")]]] : [];
    expect(byName(count.fieldReaders)).toEqual([
      ["Cart.Add", [lineOf("assigned"), lineOf("address")]],
      // A card names a function literal by the function around it.
      ["Cart.Later", [lineOf("literal")]],
      ...over,
    ]);
    expect(byName(count.fieldWriters)).toEqual([
      ["Cart.Add", [lineOf("compound"), lineOf("step"), lineOf("range")]],
      ["build", [lineOf("keyed")]],
    ]);
    const total = card("Base.total", "shop/base.go");
    expect(byName(total.fieldReaders)).toEqual([]);
    expect(byName(total.fieldWriters)).toEqual([["Cart.Add", [lineOf("promoted"), ...(strategy === "type-based" ? [lineOf("embedded")] : [])]]]);
  });
}

describe("name-based resolution", () => holds("name-based"));
describe.skipIf(!goFound)("type-based resolution", () => holds("type-based"));
