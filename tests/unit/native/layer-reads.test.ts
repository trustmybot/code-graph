// The symbol, call and layer reads and the graph and layer helpers from the Rust addon
// (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"): each answers exactly what its
// TypeScript twin in the deleted src/ answered, in value and in JSON text, on the parity tests' graphs.
// recordMiss writes the row the TypeScript one wrote, its time aside. Those answers are frozen in
// tests/fixtures/expected/unit/native/layer-reads.json (tests/lib/frozen.ts). Each case also asserts
// what it claims is in the answer, so no case passes on an empty list.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Actor, graphDbPath, openGraphDb } from "../../../src/index.ts";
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
import { makeRepos } from "./cli-binary.ts";
import type { Repos } from "./cli-binary.ts";
import { ensureNativeAddon } from "./parity.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { MAIN_LAYER } from "../../lib/values.ts";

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

const frozen = frozenAnswers(import.meta.path);


/** A symbols row as symbolCardNative takes it (SymbolRow of the deleted src/lookups.ts). */
type SymbolRow = Parameters<typeof symbolCardNative>[2];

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
    const main = unresolvedCallsOfNative(shop, MAIN_LAYER);
    frozen.expect(`unresolvedCallsOf ${MAIN_LAYER}`, main);
    expect(main.length).toBeGreaterThan(0);
    const nope = unresolvedCallsOfNative(shop, "task:nope");
    frozen.expect("unresolvedCallsOf task:nope", nope);
    expect(nope).toEqual([]);
  });
});

describe("symbolsInFileNative is symbolsInFile", () => {
  for (const file of ["src/shop.ts", "src/many.ts", "tests/shop.test.ts", "scripts/tool.rb", "nowhere.ts"]) {
    test(file, () => {
      const symbols = symbolsInFileNative(shop, MAIN_LAYER, file);
      frozen.expect(`symbolsInFile ${file}`, symbols);
      if (file.endsWith(".ts") && file !== "nowhere.ts") expect(symbols.length).toBeGreaterThan(0);
    });
  }
});

describe("callerFilesOfNative is callerFilesOf", () => {
  const cases: { name: string; ids: (db: Database) => number[]; excluded: string[]; shows?: string }[] = [
    { name: "every symbol of the layer", ids: (db) => rowsOf(db, MAIN_LAYER).map((r) => r.id), excluded: [], shows: "tests/shop.test.ts" },
    { name: "tax and total", ids: (db) => pick(db, MAIN_LAYER, ["tax", "total"]).map((r) => r.id), excluded: [], shows: "src/cart.ts" },
    { name: "tax and total, the cart left out", ids: (db) => pick(db, MAIN_LAYER, ["total", "tax"]).map((r) => r.id), excluded: ["src/cart.ts"], shows: "src/shop.ts" },
    { name: "a file's own node", ids: (db) => pick(db, MAIN_LAYER, [], ["src/shop.ts"]).map((r) => r.id), excluded: [] },
    { name: "no ids", ids: () => [], excluded: [] },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const db = openGraphDb(repos.shop);
      const ids = c.ids(db);
      db.close();
      const answer = [...callerFilesOfNative(shop, MAIN_LAYER, ids, new Set(c.excluded))];
      frozen.expect(`callerFilesOf ${c.name}`, answer);
      if (c.shows !== undefined) expect(JSON.stringify(answer)).toContain(c.shows);
    });
  }
});

describe("symbolCardNative is symbolCard", () => {
  test("each symbol of the shop graph, file nodes included", () => {
    const db = openGraphDb(repos.shop);
    const rows = rowsOf(db, MAIN_LAYER);
    db.close();
    expect(rows.some((row) => row.kind === "file")).toBe(true);
    // The unused helpers of src/many.ts are frozen as one case, so the fixture stays small.
    const many = rows.filter((row) => row.path === "src/many.ts" && row.kind !== "file");
    expect(many.length).toBeGreaterThan(200);
    frozen.expect("symbolCard of each function of src/many.ts", many.map((row) => symbolCardNative(shop, MAIN_LAYER, row)));
    for (const row of rows.filter((r) => !many.includes(r))) {
      frozen.expect(`symbolCard ${row.path} ${row.kind} ${row.qualified_name} line ${row.start_line}`, symbolCardNative(shop, MAIN_LAYER, row));
    }
  });

  test("a card names its callers, areas and concepts", () => {
    const db = openGraphDb(repos.shop);
    const [total] = pick(db, MAIN_LAYER, ["total"]);
    db.close();
    const card = symbolCardNative(shop, MAIN_LAYER, total!);
    frozen.expect(`symbolCard ${total!.path} ${total!.kind} ${total!.qualified_name} line ${total!.start_line}`, card);
    expect(JSON.stringify(card)).toContain("checkout");
    expect(JSON.stringify(card)).toContain("billing");
  });

  test("a row that lacks a column is refused, naming it", () => {
    const row = { id: 1, path: "src/shop.ts", kind: "function", name: "total" } as unknown as SymbolRow;
    expect(() => symbolCardNative(shop, MAIN_LAYER, row)).toThrow("qualified_name");
  });
});

describe("layerNotReadNative and notReadNoteNative are layerNotRead and notReadNote", () => {
  for (const [graph, layer] of [["shop", MAIN_LAYER], ["plain", MAIN_LAYER], ["shop", "task:nope"]] as const) {
    test(`${graph} ${layer}`, () => {
      const file = graph === "shop" ? shop : plain;
      const notRead = layerNotReadNative(file, layer);
      frozen.expect(`layerNotRead ${graph} ${layer}`, notRead);
      if (layer === MAIN_LAYER) expect(JSON.stringify(notRead)).toContain("Ruby");
      for (const asked of [undefined, "scripts/tool.rb", "src/shop.ts", "nowhere.rb"]) {
        const note = notReadNoteNative(file, layer, asked);
        frozen.expect(`notReadNote ${graph} ${layer} ${asked ?? "(no file)"}`, note);
        if (layer === MAIN_LAYER && asked === "scripts/tool.rb") expect(JSON.stringify(note)).toContain("unreadFile");
      }
    });
  }
});

describe("recordMissNative writes the row recordMiss writes", () => {
  const ACTORS: Actor[] = [{ kind: "human" }, { kind: "agent", role: "worker", host: "host-a" }];
  test("each actor, with and without a detail", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "code-graph-record-miss-"));
    try {
      openGraphDb(path.join(dir, "rust")).close();
      const rustFile = graphDbPath(path.join(dir, "rust"));
      const before = Date.now();
      for (const actor of ACTORS) {
        recordMissNative(rustFile, actor, "symbol", "nothing");
        recordMissNative(rustFile, actor, "find", "zzz", "no hit");
      }
      const rows = (file: string) => {
        const db = openSqlite(file);
        const all = db.query("SELECT * FROM misses ORDER BY rowid").all() as Record<string, unknown>[];
        db.close();
        return all;
      };
      const actual = rows(rustFile);
      expect(actual.length).toBe(4);
      const withoutTime = (all: Record<string, unknown>[]) => all.map(({ at, id, ...rest }) => rest);
      frozen.expect("recordMiss rows, their time aside", withoutTime(actual));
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

describe("the graph and layer helpers answer as their TypeScript twins did", () => {
  test("layerNoteParts", () => {
    for (const column of [null, "", "one note", '["a","b"]', "[]", '["a",1]', "[not json", '{"a":1}']) frozen.expect(`layerNoteParts ${JSON.stringify(column)}`, layerNotePartsNative(column));
    expect(layerNotePartsNative('["a","b"]')).toEqual(["a", "b"]);
  });

  test("layerInformationalNoteParts", () => {
    const notes = [null, "", "strategy", '["s1","s2"]', '["s1","a1"]'];
    for (const strategy_note of notes) for (const actionable_note of [null, "a1", '["a1"]', '["s2"]']) {
      const layer = { strategy_note, actionable_note };
      frozen.expect(`layerInformationalNoteParts ${JSON.stringify(layer)}`, layerInformationalNotePartsNative(layer));
    }
  });

  test("newerGraphRefusal", () => {
    for (const [file, version, program] of [["/a/graph.db", 7, undefined], ["g.db", 12, "tmb"], ["x", 1.5, undefined], ["x", -0, "p"]] as const) {
      frozen.expect(`newerGraphRefusal ${JSON.stringify([file, Object.is(version, -0) ? "-0" : version, program ?? null])}`, newerGraphRefusalNative(file, version, program));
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
    for (const [dir, repo, dataDir] of cases) frozen.expect(`graphDbPath ${JSON.stringify([dir, repo, dataDir ?? null])}`, graphDbPathNative(dir, repo, dataDir));
  });

  test("taskLayer and featureLayer", () => {
    for (const id of ["01M9", "", "a:b"]) {
      frozen.expect(`taskLayer ${JSON.stringify(id)}`, taskLayerNative(id));
      frozen.expect(`featureLayer ${JSON.stringify(id)}`, featureLayerNative(id));
    }
  });
});
