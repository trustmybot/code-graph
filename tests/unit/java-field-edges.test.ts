// Java's field edges (CODE_GRAPH.md, "Edges on proof"): a read or a write of a field links the symbol
// that owns the access, as it owns a call, to the field's node, when the field is proven. A write is an
// assignment's target, a compound one's among them, and what `++` or `--` steps; any other access is a
// read, `items.add(v)` and `slots[0] = v` among them. By name that is a simple name, `this.x`, `super.x`
// and `Type.x` (JLS 6.5.6, 15.11); with javac also `value.x`. Each access is found by the comment on its
// line, and what is expected is written by hand from the language's rules.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { jdkDescribe } from "../lib/jdk.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, lookupSymbol, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(120_000);

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "shop/Cart.java": `package shop;
import java.util.ArrayList;
import java.util.List;
public class Cart extends Base {
  static final int LIMIT = 9;
  static int made;
  List<Integer> items = new ArrayList<>(); // site:declared
  int count;
  int[] slots = new int[3];
  Spot at = new Spot();
  Cart(int count) {
    this.count = count; // site:this
    made++; // site:step
  }
  void add(int v) {
    items.add(v); // site:method-on-field
    count += v; // site:compound
    slots[0] = v; // site:element
    this.at.x = 1; // site:nested
    total = count + count; // site:inherited
  }
  int shadow(int count) {
    return count; // site:parameter
  }
  int local() {
    int items = 2;
    return items; // site:local
  }
  int limit() {
    int twice = LIMIT + LIMIT; // site:constant
    return twice + LIMIT; // site:constant-again
  }
  class Line {
    int of() { return count; } // site:inner
    int outer() { return Cart.this.count; } // site:outer-this
  }
  Runnable later() {
    return () -> count--; // site:lambda
  }
  int over(Cart other) {
    return other.count; // site:through-value
  }
  Object made() {
    return new Object() {
      int n;
      int g() { return n; } // site:anonymous
    };
  }
}
`,
  "shop/Base.java": "package shop;\nclass Base { protected int total; private int hidden; }\n",
  "shop/Spot.java": "package shop;\nclass Spot { int x; }\n",
  "shop/Sub.java": `package shop;
class Sub extends Cart {
  int count;
  Sub() { super(1); }
  int up() { return super.count; } // site:super
  int own() { return count; } // site:hides
  int lower() { return Cart.made; } // site:static
}
`,
  "shop/Point.java": `package shop;
record Point(int x, int y) {
  Point {
    x = x + 1; // site:compact
  }
  int sum() { return x + this.y; } // site:record
}
`,
  "shop/Broken.java": `package shop;
class Broken extends Missing {
  int a() { return count; } // site:unknown-supertype
  int b(Missing m) { return m.count; } // site:unknown-type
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-java-field-edges-")));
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

/** What each marked line has by name, and with javac where that is more. */
const EXPECTED: Record<string, { byName: string[]; typed?: string[] }> = {
  this: { byName: ["Cart.Cart writes Cart.count"] },
  step: { byName: ["Cart.Cart writes Cart.made"] },
  "method-on-field": { byName: ["Cart.add reads Cart.items"] },
  compound: { byName: ["Cart.add writes Cart.count"] },
  element: { byName: ["Cart.add reads Cart.slots"] },
  nested: { byName: ["Cart.add reads Cart.at"], typed: ["Cart.add reads Cart.at", "Cart.add writes Spot.x"] },
  inherited: { byName: ["Cart.add reads Cart.count", "Cart.add writes Base.total"] },
  inner: { byName: ["Cart.Line.of reads Cart.count"] },
  "outer-this": { byName: ["Cart.Line.outer reads Cart.count"] },
  lambda: { byName: [`function at line ${siteOf("lambda").line} writes Cart.count`] },
  anonymous: { byName: ["g reads n"] },
  super: { byName: ["Sub.up reads Cart.count"] },
  hides: { byName: ["Sub.own reads Sub.count"] },
  static: { byName: ["Sub.lower reads Cart.made"] },
  record: { byName: ["Point.sum reads Point.x", "Point.sum reads Point.y"] },
  "through-value": { byName: [], typed: ["Cart.over reads Cart.count"] },
  // A constant has one edge from each symbol, at its first read.
  constant: { byName: ["Cart.limit reads Cart.LIMIT"] },
  "constant-again": { byName: [] },
  // A field's own value, a nearer variable and a type no file declares.
  declared: { byName: [] },
  parameter: { byName: [] },
  local: { byName: [] },
  compact: { byName: [] },
  "unknown-supertype": { byName: [] },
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
    expect(new Set(rows.map((r) => r.strategy))).toEqual(new Set([strategy]));
  });

  test("a field's card lists its readers and its writers apart", () => {
    const [card] = lookupSymbol(db, strategy, "Cart.count", "shop/Cart.java").cards;
    const lineOf = (site: string): number => siteOf(site).line;
    const byName = (refs: { qualifiedName: string; lines: number[] }[]) => refs.map((r) => [r.qualifiedName, r.lines] as const).sort();
    const through: [string, number[]][] = strategy === "type-based" ? [["Cart.over", [lineOf("through-value")]]] : [];
    expect(byName(card!.fieldReaders)).toEqual([
      ["Cart.Line.of", [lineOf("inner")]],
      ["Cart.Line.outer", [lineOf("outer-this")]],
      ["Cart.add", [lineOf("inherited")]],
      ...through,
      ["Sub.up", [lineOf("super")]],
    ]);
    expect(byName(card!.fieldWriters)).toEqual([
      ["Cart.Cart", [lineOf("this")]],
      ["Cart.add", [lineOf("compound")]],
      // A card names a lambda by the method around it.
      ["Cart.later", [lineOf("lambda")]],
    ]);
  });
}

describe("name-based resolution", () => holds("name-based"));
jdkDescribe("type-based resolution", () => holds("type-based"));
