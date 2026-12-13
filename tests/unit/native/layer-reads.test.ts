// The symbol, call and layer reads and the graph and layer helpers from the Rust addon
// (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"): each answers exactly what its
// TypeScript twin answers, in value and in JSON text, on the parity tests' graphs. recordMiss writes
// the row the TypeScript one writes, its time aside. Each case also asserts what it claims is in the
// answer, so no parity passes on an empty list.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "../../../src/actor.ts";
import { unresolvedCallsOf } from "../../../src/build.ts";
import { BASE_LAYER, featureLayer, graphDbPath, layerInformationalNoteParts, layerNoteParts, newerGraphRefusal, openGraphDb, taskLayer } from "../../../src/database/db.ts";
import { callerFilesOf, recordMiss, type SymbolRow, symbolCard, symbolsInFile } from "../../../src/lookups.ts";
import {
  callerFilesOfNative,
  featureLayerNative,
  graphDbPathNative,
  layerInformationalNotePartsNative,
  layerNotePartsNative,
  layerNotReadNative,
  newerGraphRefusalNative,
  notReadNoteNative,
  recordMissNative,
  symbolCardNative,
  symbolsInFileNative,
  taskLayerNative,
  unresolvedCallsOfNative,
} from "../../../src/native/index.ts";
import { layerNotRead, notReadNote } from "../../../src/not-read.ts";
import { makeRepos } from "./cli-binary.ts";
import type { Repos } from "./cli-binary.ts";
import { ensureNativeAddon, expectNativeParity, expectSameAnswer } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

let repos: Repos;
let shop: string;
let plain: string;

beforeAll(async () => {
  ensureNativeAddon();
  repos = await makeRepos();
  shop = graphDbPath(repos.shop);
  plain = graphDbPath(repos.plain);
}, 600_000);

afterAll(() => repos?.remove());

const SYMBOL_COLUMNS = "id, path, kind, qualified_name, name, signature, doc, start_line, end_line, exported";

/** Every symbol row of the layer, the file nodes among them, in id order. */
function rowsOf(db: Database, layer: string): SymbolRow[] {
  return db.query(`SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE layer = ? ORDER BY id`).all(layer) as SymbolRow[];
}

/** The rows of the symbols named `names`, the file nodes of `paths`, in that order. */
function pick(db: Database, layer: string, names: string[], paths: string[] = []): SymbolRow[] {
  const rows = rowsOf(db, layer);
  return [...names.map((name) => rows.find((row) => row.name === name)!), ...paths.map((p) => rows.find((row) => row.path === p && row.kind === "file")!)];
}

describe("unresolvedCallsOfNative is unresolvedCallsOf", () => {
  test("a layer with unresolved calls, and a layer the graph does not hold", () => {
    expect(expectNativeParity(shop, BASE_LAYER, unresolvedCallsOfNative, unresolvedCallsOf).length).toBeGreaterThan(0);
    expect(expectNativeParity(shop, "task:nope", unresolvedCallsOfNative, unresolvedCallsOf)).toEqual([]);
  });
});

describe("symbolsInFileNative is symbolsInFile", () => {
  for (const file of ["src/shop.ts", "src/many.ts", "tests/shop.test.ts", "scripts/tool.rb", "nowhere.ts"]) {
    test(file, () => {
      const symbols = expectNativeParity(shop, BASE_LAYER, (f, l) => symbolsInFileNative(f, l, file), (db, l) => symbolsInFile(db, l, file));
      if (file.endsWith(".ts") && file !== "nowhere.ts") expect(symbols.length).toBeGreaterThan(0);
    });
  }
});

describe("callerFilesOfNative is callerFilesOf", () => {
  const cases: { name: string; ids: (db: Database) => number[]; excluded: string[]; shows?: string }[] = [
    { name: "every symbol of the layer", ids: (db) => rowsOf(db, BASE_LAYER).map((r) => r.id), excluded: [], shows: "tests/shop.test.ts" },
    { name: "tax and total", ids: (db) => pick(db, BASE_LAYER, ["tax", "total"]).map((r) => r.id), excluded: [], shows: "src/cart.ts" },
    { name: "tax and total, the cart left out", ids: (db) => pick(db, BASE_LAYER, ["total", "tax"]).map((r) => r.id), excluded: ["src/cart.ts"], shows: "src/shop.ts" },
    { name: "a file's own node", ids: (db) => pick(db, BASE_LAYER, [], ["src/shop.ts"]).map((r) => r.id), excluded: [] },
    { name: "no ids", ids: () => [], excluded: [] },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const answer = expectNativeParity(
        shop,
        BASE_LAYER,
        (file, layer) => {
          const db = openGraphDb(repos.shop);
          const ids = c.ids(db);
          db.close();
          return [...callerFilesOfNative(file, layer, ids, new Set(c.excluded))];
        },
        (db, layer) => [...callerFilesOf(db, layer, c.ids(db), new Set(c.excluded))],
      );
      if (c.shows !== undefined) expect(JSON.stringify(answer)).toContain(c.shows);
    });
  }
});

describe("symbolCardNative is symbolCard", () => {
  test("each symbol of the shop graph, file nodes included", () => {
    const db = openGraphDb(repos.shop);
    const rows = rowsOf(db, BASE_LAYER);
    db.close();
    expect(rows.some((row) => row.kind === "file")).toBe(true);
    for (const row of rows) expectNativeParity(shop, BASE_LAYER, (file, layer) => symbolCardNative(file, layer, row), (d, layer) => symbolCard(d, layer, row));
  });

  test("a card names its callers, areas and concepts", () => {
    const db = openGraphDb(repos.shop);
    const [total] = pick(db, BASE_LAYER, ["total"]);
    db.close();
    const card = expectNativeParity(shop, BASE_LAYER, (file, layer) => symbolCardNative(file, layer, total!), (d, layer) => symbolCard(d, layer, total!));
    expect(JSON.stringify(card)).toContain("checkout");
    expect(JSON.stringify(card)).toContain("billing");
  });

  test("a row that lacks a column is refused, naming it", () => {
    const row = { id: 1, path: "src/shop.ts", kind: "function", name: "total" } as unknown as SymbolRow;
    expect(() => symbolCardNative(shop, BASE_LAYER, row)).toThrow("qualified_name");
  });
});

describe("layerNotReadNative and notReadNoteNative are layerNotRead and notReadNote", () => {
  for (const [graph, layer] of [["shop", BASE_LAYER], ["plain", BASE_LAYER], ["shop", "task:nope"]] as const) {
    test(`${graph} ${layer}`, () => {
      const file = graph === "shop" ? shop : plain;
      const notRead = expectNativeParity(file, layer, layerNotReadNative, layerNotRead);
      if (layer === BASE_LAYER) expect(JSON.stringify(notRead)).toContain("Ruby");
      for (const asked of [undefined, "scripts/tool.rb", "src/shop.ts", "nowhere.rb"]) {
        const note = expectNativeParity(file, layer, (f, l) => notReadNoteNative(f, l, asked), (db, l) => notReadNote(db, l, asked));
        if (layer === BASE_LAYER && asked === "scripts/tool.rb") expect(JSON.stringify(note)).toContain("unreadFile");
      }
    });
  }
});

describe("recordMissNative writes the row recordMiss writes", () => {
  const ACTORS: Actor[] = [{ kind: "human" }, { kind: "agent", role: "worker", host: "host-a" }];
  test("each actor, with and without a detail", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "code-graph-record-miss-"));
    try {
      // Two empty graphs, made by the TypeScript schema.
      const ts = openGraphDb(path.join(dir, "ts"));
      openGraphDb(path.join(dir, "rust")).close();
      const tsFile = graphDbPath(path.join(dir, "ts"));
      const rustFile = graphDbPath(path.join(dir, "rust"));
      const before = Date.now();
      for (const actor of ACTORS) {
        recordMiss(ts, actor, "symbol", "nothing");
        recordMiss(ts, actor, "find", "zzz", "no hit");
        recordMissNative(rustFile, actor, "symbol", "nothing");
        recordMissNative(rustFile, actor, "find", "zzz", "no hit");
      }
      ts.close();
      const rows = (file: string) => {
        const db = new Database(file);
        const all = db.query("SELECT * FROM misses ORDER BY rowid").all() as Record<string, unknown>[];
        db.close();
        return all;
      };
      const expected = rows(tsFile);
      const actual = rows(rustFile);
      expect(actual.length).toBe(4);
      const withoutTime = (all: Record<string, unknown>[]) => all.map(({ at, id, ...rest }) => rest);
      expectSameAnswer(withoutTime(actual), withoutTime(expected));
      for (const row of actual) {
        const at = row.at as string;
        expect(at).toBe(new Date(at).toISOString());
        expect(Date.parse(at)).toBeGreaterThanOrEqual(before - 1);
        expect(Date.parse(at)).toBeLessThanOrEqual(Date.now() + 1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a graph file that is not there is refused, naming it", () => {
    expect(() => recordMissNative(path.join(tmpdir(), "no-such-graph-dir", "graph.db"), { kind: "human" }, "symbol", "x")).toThrow("no-such-graph-dir");
  });
});

describe("the graph and layer helpers answer as their TypeScript twins", () => {
  test("layerNoteParts", () => {
    for (const column of [null, "", "one note", '["a","b"]', "[]", '["a",1]', "[not json", '{"a":1}']) expectSameAnswer(layerNotePartsNative(column), layerNoteParts(column));
    expect(layerNotePartsNative('["a","b"]')).toEqual(["a", "b"]);
  });

  test("layerInformationalNoteParts", () => {
    const notes = [null, "", "strategy", '["s1","s2"]', '["s1","a1"]'];
    for (const strategy_note of notes) for (const actionable_note of [null, "a1", '["a1"]', '["s2"]']) {
      const layer = { strategy_note, actionable_note };
      expectSameAnswer(layerInformationalNotePartsNative(layer), layerInformationalNoteParts(layer));
    }
  });

  test("newerGraphRefusal", () => {
    for (const [file, version, program] of [["/a/graph.db", 7, undefined], ["g.db", 12, "tmb"], ["x", 1.5, undefined], ["x", -0, "p"]] as const) {
      expectSameAnswer(newerGraphRefusalNative(file, version, program), newerGraphRefusal(file, version, program));
    }
  });

  test("graphDbPath", () => {
    const cases: [string, string | null, string | undefined][] = [
      ["/p", null, undefined],
      ["/p/", "org/app", undefined],
      ["p", "app", ".tmb"],
      ["./p/../q", "a/b/c", "data/"],
      ["", null, ""],
      ["/", "x", ".."],
      ["p//q", "../r", "."],
    ];
    for (const [dir, repo, dataDir] of cases) expectSameAnswer(graphDbPathNative(dir, repo, dataDir), graphDbPath(dir, repo, dataDir));
  });

  test("taskLayer and featureLayer", () => {
    for (const id of ["01M9", "", "a:b"]) {
      expectSameAnswer(taskLayerNative(id), taskLayer(id));
      expectSameAnswer(featureLayerNative(id), featureLayer(id));
    }
  });
});
