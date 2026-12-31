// A member called on or read from a namespace import, `import * as api from "./api"`, resolves by
// name to what that file exports, re-exports followed; and each `export ... from` has a `re_exports`
// edge under both strategies, which is no use of what it gives (CODE_GRAPH.md, "How a name is
// looked up").
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, deadCode, impact, lookupSymbol, openGraphDb, resolveCommit, type ResolutionStrategy } from "../../../src/index.ts";
import { runCli } from "../rust-cli.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { MAIN_LAYER } from "../../lib/values.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const STRATEGIES: ResolutionStrategy[] = ["name-based", "type-based"];

const FILES: Record<string, string> = {
  "src/api.ts": [
    "export function direct() { return 1; }",
    "export function throughStar() { return 2; }",
    "export function original() { return 3; }",
    "export function read() { return 4; }",
    "export class Made {}",
    "export function namedOnly() { return 5; }",
    "export function starOnly() { return 6; }",
    "export interface Shape { size: number }",
    "export function spaced() { return 7; }",
    "export function twice() { return 8; }",
    "export function hidden() { return 9; }",
    "export function joined() { return 10; }",
    "",
  ].join("\n"),
  "src/other.ts": "export function twice() { return 0; }\n",
  "src/index.ts": [
    'export * from "./api";',
    'export * from "./other";',
    'export { original as renamed, namedOnly } from "./api";',
    'export type { Shape } from "./api";',
    'export * as space from "./api";',
    'export { join } from "node:path";',
    "",
  ].join("\n"),
  "src/top.ts": 'export { renamed as again } from "./index";\nexport * from "./index";\n',
  "src/joined.ts": 'import { joined } from "./api";\nexport { joined };\n',
  "src/main.ts": [
    'import * as api from "./api";',
    'import * as core from "./index";',
    'import * as outside from "node:path";',
    "export function main() {",
    "  api.direct();",
    "  core.throughStar();",
    "  core.renamed();",
    "  core.twice();",
    "  new api.Made();",
    '  outside.join("a");',
    "  return [api.read];",
    "}",
    "export function shadows(api: { hidden(): void }) { api.hidden(); }",
    "export function shadowsByFunction() {",
    "  function api() {}",
    "  // @ts-expect-error the function has no such member",
    "  api.hidden();",
    "}",
    "export function shadowsByClass() {",
    "  class api { static hidden() {} }",
    "  api.hidden();",
    "}",
    "",
  ].join("\n"),
};

let repo: string;
const graphs = new Map<ResolutionStrategy, ReturnType<typeof openGraphDb>>();

beforeAll(installPinnedTools);
beforeAll(async () => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-namespace-")));
  gitRepo(repo, FILES);
  for (const strategy of STRATEGIES) {
    const db = openGraphDb(path.join(repo, strategy));
    graphs.set(strategy, db);
    await buildLayer(db, repo, resolveCommit(repo, "HEAD")!, MAIN_LAYER, { force: true, strategy });
  }
});

afterAll(() => {
  for (const db of graphs.values()) db.close();
  rmSync(repo, { recursive: true, force: true });
});

type Row = { source: string; line: number; name: string; target: string | null; state: string | null };

/** The edges of `kinds` out of the file `from`. */
function edges(strategy: ResolutionStrategy, from: string, kinds: string[]): Row[] {
  return graphs
    .get(strategy)!
    .query(
      `SELECT s.qualified_name AS source, e.line, e.dst_name AS name, d.path || ':' || d.qualified_name AS target, e.call_state AS state
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND s.path = ? AND e.kind IN (${kinds.map(() => "?").join(", ")}) ORDER BY e.line, e.rowid`,
    )
    .all(MAIN_LAYER, from, ...kinds) as Row[];
}

const targetsOf = (strategy: ResolutionStrategy, source: string, name: string) =>
  edges(strategy, "src/main.ts", ["calls", "instantiates", "references"])
    .filter((row) => row.source === source && row.name === name)
    .map((row) => row.target);

const unused = (strategy: ResolutionStrategy): string[] =>
  deadCode(graphs.get(strategy)!, MAIN_LAYER, { category: "unused", limit: 100 }).rows.map((row) => row.qualifiedName);

/** The files that re-export `symbol` by name, as docs/CODE_GRAPH.md gives the query. */
const NAMED = `SELECT DISTINCT f.path FROM edges e JOIN symbols f ON f.id = e.src_id JOIN symbols s ON s.id = e.dst_id
  WHERE e.layer = ?1 AND e.kind = 're_exports' AND s.qualified_name = ?2 ORDER BY f.path`;
/** The files whose stars, one after another, reach the file of `symbol`. */
const STARS = `WITH RECURSIVE given(id) AS (
    SELECT m.id FROM symbols s JOIN symbols m ON m.layer = s.layer AND m.path = s.path AND m.kind = 'file' WHERE s.layer = ?1 AND s.qualified_name = ?2
    UNION SELECT e.src_id FROM edges e JOIN given g ON e.dst_id = g.id WHERE e.kind = 're_exports')
  SELECT DISTINCT f.path FROM edges e JOIN given g ON g.id = e.dst_id JOIN symbols f ON f.id = e.src_id
  WHERE e.kind = 're_exports' ORDER BY f.path`;
const paths = (strategy: ResolutionStrategy, sql: string, symbol: string) =>
  (graphs.get(strategy)!.query(sql).all(MAIN_LAYER, symbol) as { path: string }[]).map((row) => row.path);

for (const strategy of STRATEGIES) {
  describe(`a namespace import, ${strategy}`, () => {
    test.each([
      ["direct", "direct"],
      ["throughStar", "throughStar"],
      ["renamed", "original"],
      ["Made", "Made"],
      ["read", "read"],
    ])("its member %s is the file's export of that name, where it is declared", (member, declared) => {
      expect(targetsOf(strategy, "main", member)).toEqual([`src/api.ts:${declared}`]);
      expect(unused(strategy)).not.toContain(declared);
    });

    test("a parameter, a function or a class of its name hides it", () => {
      for (const source of ["shadows", "shadowsByFunction", "shadowsByClass"]) expect(targetsOf(strategy, source, "hidden")).not.toContain("src/api.ts:hidden");
    });
  });

  describe(`a re-export, ${strategy}`, () => {
    test("each form has an edge from its file to the declaration, or to the file a star names; one from a package has none", () => {
      const given = (file: string) => edges(strategy, file, ["re_exports"]).map((row) => [row.line, row.name, row.target]);
      expect(given("src/index.ts")).toEqual([
        [1, "*", "src/api.ts:src/api.ts"],
        [2, "*", "src/other.ts:src/other.ts"],
        [3, "original", "src/api.ts:original"],
        [3, "namedOnly", "src/api.ts:namedOnly"],
        [4, "Shape", "src/api.ts:Shape"],
        [5, "*", "src/api.ts:src/api.ts"],
      ]);
      expect(given("src/top.ts")).toEqual([
        [1, "renamed", "src/api.ts:original"],
        [2, "*", "src/index.ts:src/index.ts"],
      ]);
      expect(given("src/joined.ts")).toEqual([[2, "joined", "src/api.ts:joined"]]);
    });

    test("a reader lists the files that re-export a symbol by name, and those that star-export its file", () => {
      expect(paths(strategy, NAMED, "original")).toEqual(["src/index.ts", "src/top.ts"]);
      expect(paths(strategy, NAMED, "namedOnly")).toEqual(["src/index.ts"]);
      expect(paths(strategy, NAMED, "starOnly")).toEqual([]);
      expect(paths(strategy, STARS, "starOnly")).toEqual(["src/index.ts", "src/top.ts"]);
    });

    test("it is no use: the symbol stays unused, with no caller, importer or impact, and the file lists no callee", () => {
      expect(unused(strategy)).toEqual(expect.arrayContaining(["namedOnly", "starOnly", "joined"]));
      const db = graphs.get(strategy)!;
      const [card] = lookupSymbol(db, MAIN_LAYER, "namedOnly").cards;
      expect(card!.callers).toEqual([]);
      expect(card!.importers).toEqual([]);
      expect(lookupSymbol(db, MAIN_LAYER, "src/index.ts").cards[0]!.callees).toEqual([]);
      expect(impact(db, MAIN_LAYER, "namedOnly")).toMatchObject({ callers: [] });
      expect(db.query("SELECT count(*) AS n FROM edges WHERE kind = 're_exports' AND (call_state IS NOT NULL OR dst_id IS NULL)").get()).toEqual({ n: 0 });
    });
  });
}

test("by name, a member two stars give from two declarations stays unresolved, and one of a package is external", () => {
  const of = (name: string) => edges("name-based", "src/main.ts", ["calls"]).filter((row) => row.name === name && row.source === "main").map(({ target, state }) => ({ target, state }));
  expect(of("twice")).toEqual([{ target: null, state: "unresolved" }]);
  expect(of("join")).toEqual([{ target: null, state: "external" }]);
});

// What the dead-code listing says of a symbol that files re-export (CODE_GRAPH.md, "Answers and the Code page").
describe("the reachability of a re-exported symbol", () => {
  const LISTED: Record<string, string> = {
    "src/named.ts": "export function given() { return 1; }\nexport function called() { return 2; }\nexport function kept() { return 3; }\n",
    "src/star.ts": [
      "export function one() { return 1; }",
      "export default function main() { return 2; }",
      "export class Box {",
      "  constructor() {}",
      "  open() {",
      "    return 1;",
      "  }",
      "}",
      "export function used() { return 4; }",
      "export function tested() { return 5; }",
      "export const arrow = () => 6;",
      "",
    ].join("\n"),
    "src/both.ts": [
      "export function passed() { return 1; }",
      "export function run() { return 2; }",
      "export function typed() { return 3; }",
      "export function imported() { return 4; }",
      "export function local() { return 5; }",
      "export function own() { return local(); }",
      "",
    ].join("\n"),
    "src/index.ts": [
      'export { given, called } from "./named";',
      'export * from "./star";',
      'import { passed, run, typed, imported, local } from "./both";',
      "export { passed, run, typed, imported, local };",
      "export type Typed = typeof typed;",
      "run();",
      "",
    ].join("\n"),
    "src/main.ts": 'import { called, imported, used } from "./index";\ncalled();\nused();\n',
    "src/alone.ts": "export function alone() { return 1; }\n",
    "tests/a.test.ts": 'import { tested } from "../src/index";\ntested();\n',
  };
  let listed: string;
  beforeAll(() => {
    listed = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-re-exported-")));
    gitRepo(listed, LISTED);
  });
  afterAll(() => rmSync(listed, { recursive: true, force: true }));

  test.each(STRATEGIES)("is re-export only when a file gives it by name, by a star or as an import exported again, and nothing uses it, %s", async (strategy) => {
    const db = openGraphDb(path.join(listed, strategy));
    try {
      await buildLayer(db, listed, resolveCommit(listed, "HEAD")!, MAIN_LAYER, { force: true, strategy });
      const { rows } = deadCode(db, MAIN_LAYER, { limit: 200 });
      const of = Object.fromEntries(rows.map((row) => [row.qualifiedName, `${row.category} ${row.reachability}`]));
      expect(of).toEqual({
        given: "unused re-export-only",
        one: "unused re-export-only",
        arrow: "unused re-export-only",
        passed: "unused re-export-only",
        // A constructor goes with its class; no re-export gives a method.
        Box: "unused re-export-only",
        "Box.constructor": "unused re-export-only",
        "Box.open": "unused unused",
        // No star gives a default export.
        main: "unused unused",
        kept: "unused unused",
        own: "unused unused",
        alone: "unused unused",
        tested: "test-only test-only",
      });
    } finally {
      db.close();
    }
  });
});

describe("the count of references", () => {
  const COUNTED: Record<string, string> = {
    ".gitignore": RECORD_IGNORE,
    "src/lib.ts": "export function a() { return 1; }\nexport function b() { return a(); }\n",
    "src/main.ts": 'import { b } from "./lib";\nexport function main() { return b(); }\n',
    "src/index.ts": "export const here = 1;\n",
  };
  let counted: string;
  beforeEach(() => {
    counted = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-counted-")));
    gitRepo(counted, COUNTED);
  });
  afterEach(() => rmSync(counted, { recursive: true, force: true }));

  test.each(STRATEGIES)("is the same in `index` and `stats` after each form of re-export is added, %s", async (strategy) => {
    const run = async (...args: string[]) => {
      const out: string[] = [];
      expect(await runCli(args, { out: (t) => out.push(t), err: () => {}, cwd: counted })).toBe(0);
      return out.join("\n");
    };
    const counts = async () => {
      const indexed = / (\d+) references/.exec(await run("index", "--strategy", strategy))?.[1];
      return { index: Number(indexed), stats: JSON.parse(await run("stats", "--json")).references };
    };
    const before = await counts();
    expect(before.stats).toBeGreaterThan(0);
    expect(before.index).toBe(before.stats);
    commitFiles(counted, { "src/index.ts": `${COUNTED["src/index.ts"]}export { a, b as c } from "./lib";\nexport * from "./lib";\nexport * as space from "./lib";\n` }, "re-exports");
    expect(await counts()).toEqual(before);
    const db = openGraphDb(counted);
    try {
      expect(db.query("SELECT count(*) AS n FROM edges WHERE kind = 're_exports'").get()).toEqual({ n: 4 });
    } finally {
      db.close();
    }
  });
});

test("a namespace import has an import edge to the module's file", () => {
  expect(edges("name-based", "src/main.ts", ["imports"]).map((row) => row.target)).toEqual(["src/api.ts:src/api.ts", "src/index.ts:src/index.ts", null]);
});

describe("a file that exports a namespace as a whole, and types that share a name", () => {
  const DECLARED: Record<string, string> = {
    "src/shapes.ts": "declare namespace shapes {\n  interface Row { id: number }\n}\ndeclare const shapes: { row: shapes.Row };\nexport = shapes;\n",
    "src/uses.ts": 'import type { Row } from "./shapes";\nexport function first(row: Row) { return row; }\n',
    "src/whole.ts": 'import type shapes = require("./shapes");\nexport type All = shapes.Row;\n',
    "src/both.ts": "namespace Inner {\n  export interface Item { a: 1 }\n}\nexport interface Item { b: 1 }\nexport type Held = Inner.Item;\nexport class Box { lid() {} }\nexport interface Box { size: number }\n",
    "src/items.ts": 'import { Box, type Item } from "./both";\nexport function open(item: Item, box: Box) { return [item, new Box(), box.lid()]; }\n',
  };
  let other: string;
  let graph: ReturnType<typeof openGraphDb>;

  beforeAll(async () => {
    other = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-export-namespace-")));
    gitRepo(other, DECLARED);
    graph = openGraphDb(other);
    await buildLayer(graph, other, resolveCommit(other, "HEAD")!, MAIN_LAYER, { force: true, strategy: "name-based" });
  });

  afterAll(() => {
    graph.close();
    rmSync(other, { recursive: true, force: true });
  });

  const linked = (from: string) =>
    (
      graph
        .query(
          `SELECT DISTINCT e.kind || ' ' || d.path || ':' || d.qualified_name || ':' || d.start_line AS edge FROM edges e
             JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.path = ? ORDER BY edge`,
        )
        .all(MAIN_LAYER, from) as { edge: string }[]
    ).map((row) => row.edge);

  test("an import by name links to what the namespace of `export =` declares", () => {
    expect(linked("src/uses.ts")).toEqual(["imports src/shapes.ts:Row:2", "uses_type src/shapes.ts:Row:2"]);
  });

  test("an import by `require` links to the file", () => {
    expect(linked("src/whole.ts")).toEqual(["imports src/shapes.ts:src/shapes.ts:1"]);
  });

  test("an import links to the file's own type, not to one of its namespace, and to a class its interface merges with", () => {
    expect(linked("src/items.ts")).toEqual([
      "calls src/both.ts:Box.lid:6",
      "imports src/both.ts:Box:6",
      "imports src/both.ts:Item:4",
      "instantiates src/both.ts:Box:6",
      "uses_type src/both.ts:Box:6",
      "uses_type src/both.ts:Item:4",
    ]);
    expect(graph.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND qualified_name = 'Box'").get(MAIN_LAYER)).toEqual({ n: 1 });
  });
});
