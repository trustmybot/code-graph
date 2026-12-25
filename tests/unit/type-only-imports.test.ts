// The mark of an import that takes a type alone, and the filters of the edges between areas that read
// it and the files' types of code: `import type` and its forms in TypeScript, an import under
// `if TYPE_CHECKING:` in Python, the same by either strategy; and `edges` narrowed by them in each of
// its views, with one answer from the command, the MCP server and the package.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Actor, type AreaEdges, type AreaEdgesOptions, areaEdges, buildLayer, EXTRACTOR_VERSION, GRAPH_SCHEMA_VERSION, layerRow, lookupSymbol, openGraphDb, upsertArea } from "../../src/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { errorsOf, runCli } from "./rust-cli.ts";

setDefaultTimeout(60_000);

const ACTOR: Actor = { kind: "human" };
const lines = (...l: string[]) => [...l, ""].join("\n");

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "package.json": '{"type":"module"}\n',
  "tsconfig.json": '{"compilerOptions":{"strict":true,"allowImportingTsExtensions":true,"noEmit":true}}\n',
  "src/engine/model.ts": lines("export interface Row { id: number }", "export type Size = number;", "export function load(): number { return 1; }", "export default class Shelf {}"),
  // `index.ts` gives each of them again, two marked as types.
  "src/engine/index.ts": lines("export { load, type Size } from './model.ts';", "export type { Row } from './model.ts';", "export * from './more.ts';"),
  "src/engine/more.ts": lines("export function more(): number { return 2; }"),
  "src/cli/marked.ts": lines("import type { Row, Size } from '../engine/model.ts';", "import type Shelf from '../engine/model.ts';", "import type * as ns from '../engine/model.ts';", "export type All = [Row, Size, Shelf, ns.Row];"),
  "src/cli/mixed.ts": lines("import { type Row, load } from '../engine/model.ts';", "export function run(r: Row) { return load() + r.id; }"),
  "src/cli/through.ts": lines("import type { Row } from '../engine/index.ts';", "import { load } from '../engine/index.ts';", "import type { load as loadType } from '../engine/index.ts';", "export function via(r: Row, l: typeof loadType) { return load() + l() + r.id; }"),
  // Not marked, so it counts as loading code though it is used only as a type.
  "src/cli/unmarked.ts": lines("import { Row } from '../engine/model.ts';", "export type Mine = Row;"),
  "src/cli/dynamic.ts": lines("export async function later() {", "  const { load } = await import('../engine/model.ts');", "  return load();", "}"),
  "tests/cli/run.test.ts": lines("import { load } from '../../src/engine/model.ts';", "import type { Row } from '../../src/engine/model.ts';", "export function checks(r: Row) { return load() + r.id; }"),
  "py/engine/core.py": lines("class Row:", "    pass", "", "def load():", "    return Row()"),
  "py/engine/__init__.py": "",
  "py/__init__.py": "",
  "py/cli/__init__.py": "",
  "py/cli/main.py": lines(
    "import typing as t",
    "from typing import TYPE_CHECKING",
    "if TYPE_CHECKING:",
    "    from py.engine.core import Row",
    "else:",
    "    from py.engine.core import load",
    "if t.TYPE_CHECKING:",
    "    from py.engine import core",
  ),
};

type Imported = { from: string; name: string; kind: string; target: string | null; hint: string; typeOnly: number };

let scratch: string;

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-type-only-")));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe.each(["name-based", "type-based"])("an import that takes a type alone, %s", (strategy) => {
  let repo: string;
  let commit: string;

  const run = async (...args: string[]): Promise<string> => {
    const [out, err]: [string[], string[]] = [[], []];
    const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
    return out.join("\n");
  };
  const ask = <T>(answer: (db: ReturnType<typeof openGraphDb>) => T): T => {
    const db = openGraphDb(repo);
    try {
      return answer(db);
    } finally {
      db.close();
    }
  };
  /** The import and re-export edges written in `file`, each as "name -> target", marked "type" when type-only. */
  const marks = (file: string, kind = "imports"): string[] =>
    ask((db) =>
      (db.query("SELECT s.path AS 'from', e.dst_name AS name, e.kind, d.qualified_name AS target, e.hint, e.type_only AS typeOnly FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND e.kind = ? ORDER BY e.line, e.rowid").all(MAIN_LAYER, file, kind) as Imported[])
        .filter((e) => e.target !== null)
        .map((e) => `${e.name} -> ${e.target}${e.hint === "<re-exported>" ? " re-exported" : ""}${e.typeOnly === 1 ? " type" : ""}`),
    );
  const edges = (options: AreaEdgesOptions): AreaEdges => ask((db) => areaEdges(db, MAIN_LAYER, options));

  beforeAll(async () => {
    repo = path.join(scratch, strategy);
    commit = gitRepo(repo, FILES);
    await run("index", "--strategy", strategy);
    ask((db) => {
      for (const [name, include] of [["cli", ["src/cli/**", "tests/cli/**", "py/cli/**"]], ["engine", ["src/engine/**", "py/engine/**"]]] as const) {
        expect("area" in upsertArea(db, ACTOR, { name, purpose: `The ${name}.`, include: [...include], exclude: [] }, commit)).toBe(true);
      }
    });
  }, 600_000);

  test("is marked in each form TypeScript has, name by name in a mixed statement", () => {
    expect(marks("src/cli/marked.ts")).toEqual(["Row -> Row type", "Size -> Size type", "default -> src/engine/model.ts type", "default -> Shelf re-exported type", "* -> src/engine/model.ts type"]);
    expect(marks("src/cli/mixed.ts")).toEqual(["Row -> Row type", "load -> load"]);
    expect(marks("src/cli/unmarked.ts")).toEqual(["Row -> Row"]);
    expect(marks("src/cli/dynamic.ts")).toEqual(["load -> load"]);
  });

  test("keeps its mark on the edge to the definition behind a re-export, whatever the re-export says", () => {
    expect(marks("src/cli/through.ts")).toEqual([
      "Row -> src/engine/index.ts type",
      "Row -> Row re-exported type",
      "load -> src/engine/index.ts",
      "load -> load re-exported",
      "load -> src/engine/index.ts type",
      "load -> load re-exported type",
    ]);
    expect(marks("src/engine/index.ts", "re_exports")).toEqual(["load -> load", "Size -> Size type", "Row -> Row type", "* -> src/engine/more.ts"]);
  });

  test("is marked in Python under TYPE_CHECKING, and not in its else branch", () => {
    expect(marks("py/cli/main.py")).toEqual(["Row -> Row type", "load -> load", "core -> py/engine/core.py type"]);
  });

  test("is marked on a card's importers when every import of the row is type-only", async () => {
    const importers = (name: string, file: string) => ask((db) => lookupSymbol(db, MAIN_LAYER, name, file)).cards[0]!.importers.map((r) => [r.path, r.typeOnly]);
    expect(importers("Row", "src/engine/model.ts")).toEqual([
      ["src/cli/marked.ts", true],
      ["src/cli/mixed.ts", true],
      ["src/cli/through.ts", true],
      ["src/cli/unmarked.ts", undefined],
      ["tests/cli/run.test.ts", true],
    ]);
    // `through.ts` imports it as a type and to run it.
    expect(importers("load", "src/engine/model.ts")).toEqual([["src/cli/dynamic.ts", undefined], ["src/cli/mixed.ts", undefined], ["src/cli/through.ts", undefined], ["tests/cli/run.test.ts", undefined]]);
    const card = await run("symbol", "Row", "--path", "src/engine/model.ts");
    expect(card).toMatch(/src\/cli\/marked\.ts.*type-only/);
    expect(card).not.toMatch(/src\/cli\/unmarked\.ts.*type-only/);
  });

  test("narrows the edges between areas, in each view", () => {
    const all = { from: "cli", to: "engine", kind: "import" } as const;
    const counts = (options: AreaEdgesOptions) => edges(options).edges;
    // Type-only: 4 in marked.ts, 1 in mixed.ts, 2 in through.ts, 1 in run.test.ts and 2 in main.py.
    expect(counts(all)).toBe(16);
    expect(counts({ ...all, imports: "type-only" })).toBe(10);
    expect(counts({ ...all, imports: "loading" })).toBe(6);
    for (const imports of ["type-only", "loading"] as const) {
      const pairs = edges({ from: "cli", to: "engine", imports });
      if (pairs.view !== "pairs") throw new Error(`expected pairs, got ${pairs.view}`);
      const samples = pairs.pairs.flatMap((p) => p.samples);
      expect(samples).toHaveLength(pairs.edges);
      expect(samples.every((s) => s.kind === "import" && s.typeOnly === (imports === "type-only"))).toBe(true);
      expect(edges({ from: "cli", imports })).toMatchObject({ view: "from", imports, edges: pairs.edges, rows: [{ area: "engine", count: pairs.edges }] });
      expect(edges({ to: "engine", imports })).toMatchObject({ view: "to", edges: pairs.edges });
      expect(edges({ imports })).toMatchObject({ view: "matrix", imports });
    }
    // The areas of a test file are its own and the tests area: each has a row in the matrix.
    expect(edges({ imports: "loading" })).toMatchObject({ edges: 6, rows: [{ from: "cli", to: "engine", count: 6 }, { from: "tests", to: "engine", count: 1 }] });
  });

  test("narrows by the type of code of each side, so the tests of an area that load code of another are one lookup", () => {
    expect(edges({ from: "cli", to: "engine", imports: "loading", fromCodeType: "test" })).toEqual({
      view: "pairs",
      from: "cli",
      to: "engine",
      kind: null,
      imports: "loading",
      fromCodeType: "test",
      offset: 0,
      limit: 20,
      total: 1,
      edges: 1,
      pairs: [{ source: "tests/cli/run.test.ts", target: "src/engine/model.ts", count: 1, samples: [{ caller: "tests/cli/run.test.ts", callee: "load", kind: "import", line: 1, typeOnly: false }], more: 0 }],
    });
    const both = edges({ from: "cli", kind: "import" }).edges;
    expect(edges({ from: "cli", kind: "import", fromCodeType: "test" }).edges).toBe(2);
    expect(edges({ from: "cli", kind: "import", fromCodeType: "product" }).edges).toBe(both - 2);
    expect(edges({ to: "engine", kind: "import", toCodeType: "product" }).edges).toBe(both);
    expect(edges({ to: "engine", kind: "import", toCodeType: "test" })).toMatchObject({ edges: 0, rows: [] });
    expect(edges({ fromCodeType: "test", kind: "import" })).toMatchObject({ view: "matrix", rows: [{ from: "cli", to: "engine", count: 2 }, { from: "tests", to: "engine", count: 2 }] });
    // A call has a type of code as an import has, and says nothing of types.
    const calls = edges({ from: "cli", to: "engine", kind: "call", fromCodeType: "test" });
    if (calls.view !== "pairs") throw new Error(`expected pairs, got ${calls.view}`);
    expect(calls.pairs[0]!.samples).toEqual([{ caller: "checks", callee: "load", kind: "call", line: 3 }]);
  });

  test("the command and the MCP server answer as the package does", async () => {
    const client = new Client({ name: "type-only-imports", version: "0.0.0" });
    await client.connect(new StdioClientTransport({ command: ensureCliBinary(), args: ["mcp", "--repo", repo], stderr: "ignore" }));
    try {
      for (const areas of [{ from: "cli", to: "engine" }, { from: "cli" }, { to: "engine" }, {}]) {
        for (const filters of [{ imports: "type-only" }, { imports: "loading", fromCodeType: "test", toCodeType: "product" }, { kind: "call", fromCodeType: "product" }] as const) {
          const asked: AreaEdgesOptions = { ...areas, ...filters };
          const answer = JSON.parse(JSON.stringify(edges(asked)));
          const dashed = Object.entries(asked).flatMap(([name, value]) => [`--${name.replace("CodeType", "-code-type")}`, String(value)]);
          const { graph: _graph, freshness: _freshness, ...printed } = JSON.parse(await run("edges", ...dashed, "--json"));
          expect(printed).toMatchObject(answer);
          const snake = Object.fromEntries(Object.entries(asked).map(([name, value]) => [name.replace("CodeType", "_code_type"), value]));
          const reply = (await client.callTool({ name: "code_graph_edges", arguments: snake })) as { content: { text: string }[] };
          expect(JSON.parse(reply.content[0]!.text)).toMatchObject(answer);
        }
      }
    } finally {
      await client.close();
    }
    const text = await run("edges", "--from", "cli", "--to", "engine", "--imports", "type-only", "--from-code-type", "test");
    expect(text).toContain("type-only imports from cli (test files) to engine: 1 edge in 1 file pair");
    expect(text).toMatch(/import tests\/cli\/run\.test\.ts -> Row {2}line 2 {2}type-only/);
    expect(await run("edges", "--imports", "loading", "--to-code-type", "test")).toContain("No loading imports between areas, to test files.");
  });

  test("a value a filter does not take is refused, and so are type-only calls", async () => {
    const refusal = async (...args: string[]) => {
      const err: string[] = [];
      expect(await runCli(["edges", ...args], { out: () => {}, err: (t) => err.push(t), cwd: repo })).not.toBe(0);
      return err.join("\n");
    };
    expect(await refusal("--imports", "types")).toContain("--imports must be type-only or loading, got types");
    expect(await refusal("--from-code-type", "prod")).toContain("--from-code-type must be test or product, got prod");
    expect(await refusal("--to-code-type", "")).toContain("--to-code-type must be test or product, got ");
    expect(await refusal("--imports", "loading", "--kind", "call")).toContain("does not go with --kind call");
    expect(() => edges({ imports: "types" as never })).toThrow("imports must be type-only or loading, got types");
    expect(() => edges({ fromCodeType: "prod" as never })).toThrow("fromCodeType must be test or product, got prod");
    expect(() => edges({ toCodeType: "prod" as never })).toThrow("toCodeType must be test or product, got prod");
    expect(() => edges({ imports: "loading", kind: "call" })).toThrow("imports lists imports alone, so it does not go with kind call");
  });

  test("a graph of schema 30 gains the column, and an index at the same commit fills it", async () => {
    const before = marks("src/cli/marked.ts");
    ask((db) => {
      db.run("ALTER TABLE edges DROP COLUMN type_only");
      db.run("PRAGMA user_version = 30");
    });
    ask((db) => {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(layerRow(db, MAIN_LAYER)).toMatchObject({ commit_sha: commit, extractor: 0 });
    });
    await run("index", "--strategy", strategy);
    expect(ask((db) => layerRow(db, MAIN_LAYER))).toMatchObject({ commit_sha: commit, extractor: EXTRACTOR_VERSION });
    expect(marks("src/cli/marked.ts")).toEqual(before);
    expect(before).toContain("Row -> Row type");
  });
});
