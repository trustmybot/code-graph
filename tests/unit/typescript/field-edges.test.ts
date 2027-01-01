// Field edges for TypeScript and JavaScript (CODE_GRAPH.md, "Edges on proof"): a read or a write of a
// field links the symbol that owns the access to the field's node, only when the object's type is
// proven, by name or by the TypeScript compiler. A write is an assignment's target, an update's, what
// `delete` removes, or a name an object literal of a proven type gives; any other access is a read.
// The fixture is a program of its own; each expectation is read off the language's rules, not off the
// graph's output. Each access is found by the comment on its line.
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, lookupSymbol, openGraphDb } from "../../../src/index.ts";
import { git } from "../../lib/git.ts";
import { commitFiles } from "../../lib/project.ts";

setDefaultTimeout(60_000);

const MODELS = `export interface Shape {
  width: number;
  "line-width": number;
  paint: () => void;
  area(): number;
}
export type Box = { height: number };
export class Base {
  kept = 0;
  static shared = 0;
  hidden = 1;
}
export class Cart extends Base {
  items: number[] = [];
  count = 0;
  at = { x: 1 };
  #secret = 1;
  static limit = 10;
  run = () => this.count; // site:field-function
  constructor(private owner: string, plain: string) {
    super();
    this.owner = plain; // site:parameter-property
  }
  get total() { return this.count; }
  hidden() {}
  use(v: number) {
    this.items.push(v); // site:method-on-value
    this.at.x = v; // site:member-written
    this.count += 1; // site:augmented
    this.count++; // site:update
    this.items[0] = v; // site:element-written
    delete this.at; // site:delete
    this.#secret = this.count; // site:private
    (this.count as number) = 2; // site:cast-target
    [this.count] = [1]; // site:array-target
    this.run(); // site:call
    this.total; // site:accessor
    this.kept = 2; // site:inherited
    this.hidden; // site:method-hides
    return this.count + this.count; // site:twice
  }
  static make() {
    this.limit = 3; // site:static-this
    this.shared; // site:static-inherited
    this.count; // site:static-this-instance
    function inner(this: unknown) { return this.count; } // site:other-this
  }
  get(count: number) {
    return count; // site:bare-name
  }
}
export class Other { count = 0; }
export namespace Shade {
  export let tint = 1;
  const depth = 2;
  export const { red, blue: green } = { red: 1, blue: 2 };
  export const mix = () => tint; // site:namespace-read
  export function deepen(by: number) {
    tint = depth + by; // site:namespace-write
    return [red, green]; // site:namespace-destructured
  }
  export function hide(tint: number) {
    const depth = tint;
    return [depth]; // site:namespace-hidden
  }
}
export namespace Shade {
  export function again() { return [tint]; } // site:namespace-merged
  export namespace Inner { export const far = 1; }
}
`;

const USES = `import { Base, type Box, Cart, type Shape, Shade, type Other } from "./models";
export function typed(cart: Cart, shape: Shape, box: Box) {
  cart.count; // site:typed
  cart?.count; // site:optional
  cart["count"]; // site:string-key
  cart.count = 1; // site:typed-write
  shape.width = 2; // site:interface
  shape["line-width"]; // site:dashed
  box.height; // site:alias
  shape.paint(); // site:function-property-call
  shape.area; // site:interface-method
}
export function made() {
  const cart = new Cart("a", "b");
  return cart.count; // site:made
}
export function statics() {
  Cart.limit = 4; // site:static
  Cart.shared; // site:static-parent
  Base.shared; // site:static-own
  (Cart as any).count; // site:static-instance
}
export function taken(cart: Cart) {
  const { count, at: place } = cart; // site:destructured
  let n = 0;
  ({ count: n } = cart); // site:destructured-assign
  return [count, place, n];
}
export function takenParameter({ count }: Cart) { // site:destructured-parameter
  return count;
}
export function unproven(any: any, untyped) {
  any.count; // site:any
  untyped.count; // site:untyped
  const plain = { count: 1 }; // site:plain-literal
  return plain.count; // site:plain-object
}
export function shadowed(Cart: { limit: number }) {
  return Cart.limit; // site:shadowed
}
export const shape: Shape = { width: 1, "line-width": 2, paint() {}, area: () => 1 }; // site:literal
export function either(x: Cart | Other) {
  return x.count; // site:union
}
export const labels: { [K in keyof Shape]?: string } = { width: "w" }; // site:remapped
export function part(some: Partial<Shape>) {
  return some.width; // site:mapped
}
export function inferred(all: Cart[]) {
  return all[0]!.count; // site:element
}
export function outside() {
  Shade.tint = 3; // site:namespace-outside
  return Shade.Inner.far; // site:namespace-nested
}
`;

const MORE = `import * as models from "./models";
const Made = class {
  depth = 1;
  static total = 0;
  sink() {
    this.depth = 2; // site:class-expression
  }
  static sum() {
    this.total; // site:class-expression-static
  }
};
export class Ring {
  static size = 1;
  static {
    this.size = 2; // site:static-block
  }
  inner = { deep: 1 };
  find = (v: { deep: number }) => {
    const { inner: { deep } } = this; // site:nested-pattern
    for (this.inner of [v]) break; // site:loop-target
    return () => this.inner; // site:arrow-this
  };
}
export function load() { return load.cache; } // site:function-namespace
export namespace load { export let cache = 1; }
export function through() {
  return models.Cart.limit; // site:module-member
}
export function rest(ring: Ring) {
  const { ...all } = ring; // site:rest
  return { ...ring, all }; // site:spread
}
export type Size = typeof Ring.size; // site:type-query
`;

const JS = `export class Stock {
  size = 0;
  static all = 1;
  grow() {
    this.size++; // site:js-write
    return Stock.all; // site:js-static
  }
}
export function open() {
  const stock = new Stock();
  return stock.size; // site:js-made
}
`;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: false, allowJs: true, target: "es2022", module: "esnext", moduleResolution: "bundler" } }),
  "src/models.ts": MODELS,
  "src/uses.ts": USES,
  "src/more.ts": MORE,
  "src/stock.js": JS,
};

/** Where the comment `// site:<marker>` is written, as `file:line`. */
function placeOf(marker: string): string {
  for (const [file, text] of Object.entries(FILES)) {
    const line = text.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`)) + 1;
    if (line > 0) return `${file}:${line}`;
  }
  throw new Error(`no line marked // site:${marker}`);
}

type Strategy = "name-based" | "type-based";

let project: string;
const graphs = new Map<Strategy, { db: Database; edges: { place: string; edge: string; strategy: string }[] }>();

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-field-edges-")));
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, FILES);
  for (const strategy of ["name-based", "type-based"] as const) {
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, strategy, { force: true, strategy });
    const edges = db
      .query(
        `SELECT s.path || ':' || e.line AS place, s.qualified_name || ' ' || CASE e.kind WHEN 'reads_field' THEN 'reads' ELSE 'writes' END || ' ' || d.qualified_name AS edge, e.strategy
           FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND e.kind IN ('reads_field', 'writes_field') ORDER BY edge`,
      )
      .all(strategy) as { place: string; edge: string; strategy: string }[];
    graphs.set(strategy, { db, edges });
  }
});

afterAll(() => {
  for (const { db } of graphs.values()) db.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const at = (strategy: Strategy, marker: string): string[] => graphs.get(strategy)!.edges.filter((e) => e.place === placeOf(marker)).map((e) => e.edge);

/** What each line makes with both strategies. */
const BOTH: Record<string, string[]> = {
  "field-function": ["Cart.run reads Cart.count"],
  "parameter-property": ["Cart.constructor writes Cart.owner"],
  "method-on-value": ["Cart.use reads Cart.items"],
  "member-written": ["Cart.use reads Cart.at"],
  augmented: ["Cart.use writes Cart.count"],
  update: ["Cart.use writes Cart.count"],
  "element-written": ["Cart.use reads Cart.items"],
  delete: ["Cart.use writes Cart.at"],
  private: ["Cart.use reads Cart.count", "Cart.use writes Cart.#secret"],
  "cast-target": ["Cart.use writes Cart.count"],
  "array-target": ["Cart.use writes Cart.count"],
  call: [],
  accessor: [],
  inherited: ["Cart.use writes Base.kept"],
  "method-hides": [],
  twice: ["Cart.use reads Cart.count"],
  "static-this": ["Cart.make writes Cart.limit"],
  "static-inherited": ["Cart.make reads Base.shared"],
  "static-this-instance": [],
  "other-this": [],
  "bare-name": [],
  "namespace-read": ["mix reads Shade.tint"],
  "namespace-write": ["deepen reads Shade.depth", "deepen writes Shade.tint"],
  "namespace-destructured": ["deepen reads Shade.green", "deepen reads Shade.red"],
  "namespace-hidden": [],
  "namespace-merged": ["again reads Shade.tint"],
  typed: ["typed reads Cart.count"],
  optional: ["typed reads Cart.count"],
  "string-key": ["typed reads Cart.count"],
  "typed-write": ["typed writes Cart.count"],
  interface: ["typed writes Shape.width"],
  dashed: ["typed reads Shape.line-width"],
  alias: ["typed reads Box.height"],
  "function-property-call": [],
  "interface-method": [],
  made: ["made reads Cart.count"],
  static: ["statics writes Cart.limit"],
  "static-parent": ["statics reads Base.shared"],
  "static-own": ["statics reads Base.shared"],
  "static-instance": [],
  destructured: ["taken reads Cart.at", "taken reads Cart.count"],
  "destructured-assign": ["taken reads Cart.count"],
  "destructured-parameter": ["takenParameter reads Cart.count"],
  any: [],
  untyped: [],
  "plain-literal": [],
  "plain-object": [],
  shadowed: [],
  "namespace-outside": ["outside writes Shade.tint"],
  "namespace-nested": ["outside reads Shade.Inner.far"],
  "class-expression": ["sink writes depth"],
  "class-expression-static": ["sum reads total"],
  "static-block": ["Ring writes Ring.size"],
  "nested-pattern": ["Ring.find reads Ring.inner"],
  "loop-target": ["Ring.find writes Ring.inner"],
  "arrow-this": ["function at line 21 reads Ring.inner"],
  rest: [],
  spread: [],
  "type-query": [],
  "js-write": ["Stock.grow writes Stock.size"],
  "js-static": ["Stock.grow reads Stock.all"],
  "js-made": ["open reads Stock.size"],
};

/** What the compiler alone proves. */
const COMPILER_ONLY: Record<string, string[]> = {
  literal: ["shape writes Shape.line-width", "shape writes Shape.paint", "shape writes Shape.width"],
  union: ["either reads Cart.count", "either reads Other.count"],
  "function-namespace": ["load reads load.cache"],
  "module-member": ["through reads Cart.limit"],
  remapped: [],
  mapped: ["part reads Shape.width"],
  element: ["inferred reads Cart.count"],
};

for (const strategy of ["name-based", "type-based"] as const) {
  describe(`${strategy} resolution`, () => {
    for (const [marker, want] of Object.entries(BOTH)) {
      test(`${marker}: ${want.length === 0 ? "no edge" : want.join(", ")}`, () => {
        expect(at(strategy, marker)).toEqual(want);
      });
    }

    for (const [marker, want] of Object.entries(COMPILER_ONLY)) {
      test(`${marker}: ${strategy === "type-based" ? want.join(", ") : "no edge, as no name proves it"}`, () => {
        expect(at(strategy, marker)).toEqual(strategy === "type-based" ? want : []);
      });
    }

    test("each edge says which strategy proved it", () => {
      const { edges } = graphs.get(strategy)!;
      expect(edges.length).toBeGreaterThan(40);
      expect(new Set(edges.map((e) => e.strategy))).toEqual(new Set([strategy]));
    });

    test("a field's card lists its readers and its writers apart", () => {
      const [card] = lookupSymbol(graphs.get(strategy)!.db, strategy, "Shade.tint", "src/models.ts").cards;
      const names = (rows: readonly { qualifiedName: string }[]) => rows.map((r) => r.qualifiedName).sort();
      expect(names(card!.fieldReaders)).toEqual(["again", "mix"]);
      expect(names(card!.fieldWriters)).toEqual(["deepen", "outside"]);
    });

    test("an access that is not proven is no unresolved reference", () => {
      const rows = graphs.get(strategy)!.db.query("SELECT COUNT(*) AS n FROM edges WHERE layer = ? AND kind IN ('reads_field', 'writes_field') AND dst_id IS NULL").get(strategy) as { n: number };
      expect(rows.n).toBe(0);
    });
  });
}

test("a namespace is a type that holds its variables, exported or not, as fields", () => {
  const rows = graphs
    .get("type-based")!
    .db.query(
      `SELECT d.qualified_name AS name, d.kind, p.qualified_name AS parent FROM symbols d LEFT JOIN symbols p ON p.id = d.parent_id
        WHERE d.layer = 'type-based' AND d.qualified_name LIKE 'Shade%' ORDER BY name`,
    )
    .all() as { name: string; kind: string; parent: string }[];
  expect(rows.map((r) => `${r.kind} ${r.name} in ${r.parent}`)).toEqual([
    "type Shade in src/models.ts",
    "type Shade.Inner in Shade",
    "field Shade.Inner.far in Shade.Inner",
    "field Shade.depth in Shade",
    "field Shade.green in Shade",
    "field Shade.red in Shade",
    "field Shade.tint in Shade",
  ]);
});

test("the compiler links the accesses of a repo that makes no call", async () => {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-field-edges-")));
  try {
    git(repo, "init", "-q", "-b", "main");
    const sha = commitFiles(repo, { ".gitignore": ".code-graph/\n", "src/a.ts": "interface Box { deep: { far: number }; near: number }\nexport const first = (all: Box[]) => all[0]!.near;\n" });
    const db = openGraphDb(repo, null);
    await buildLayer(db, repo, sha, "g", { force: true, strategy: "type-based" });
    const rows = db.query("SELECT d.qualified_name AS name, e.strategy FROM edges e JOIN symbols d ON d.id = e.dst_id WHERE e.kind = 'reads_field'").all();
    expect(rows).toEqual([{ name: "Box.near", strategy: "type-based" }]);
    db.close();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
