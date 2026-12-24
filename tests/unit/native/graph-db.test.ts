// graph.db's writing side in Rust (docs/RUST_MIGRATION.md, "Step 2: the build, by name"; the SQLite
// schema was the contract between the halves): a new graph has the sqlite_master rows and pragmas a
// graph the deleted TypeScript made had; a graph of every older schema is upgraded to the schema and
// rows the TypeScript upgraded it to; the rows a TypeScript build wrote, written again through the
// Rust writers into a new graph, give the contents the TypeScript build left in every table; dropping
// a layer and reading its row agree; the layer helpers, the ids of the deleted src/id.ts and the
// summaries of the deleted src/summary.ts answer alike. The TypeScript answers are frozen in
// tests/fixtures/expected/unit/native/graph-db.json (tests/lib/frozen.ts), and the rows the
// TypeScript build wrote in tests/fixtures/graph-db/layer-rows.json: that build was today's TypeScript
// indexer with rust-analyzer's adapter answering on a stand-in, so the rows hold resolved, external
// and unresolved calls with reasons, calls with several targets and may edges. An id or a time made at
// the moment is written as a placeholder before it is compared. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, GRAPH_SCHEMA_VERSION, openGraphDb, taskLayer } from "../../../src/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { FROZEN_COMMIT_SKIP, filesAtFrozenCommit, textAtFrozenCommit } from "./frozen-commit.ts";
import { contentsOf, fileJournalMode, makeOldGraph, native, OLDER_SCHEMAS, schemaOf } from "./graph-db.ts";
import { ensureNativeAddon, ROOT } from "./parity.ts";
import { openSqlite } from "../../lib/graph-file.ts";

setDefaultTimeout(120_000);

const frozen = frozenAnswers(import.meta.path);
const TASK_LAYER = taskLayer("01TASK");

/** The rows of the base and task layers the TypeScript build wrote, as the Rust writers take them. */
const LAYER_ROWS = path.join(ROOT, "tests", "fixtures", "graph-db", "layer-rows.json");

/** The tests area's id and times: made at random and at the moment, so two new graphs differ in them alone. */
const AREA_MADE = ["areas.id", "areas.created_at", "areas.updated_at"];

/** What a build's knowledge recheck writes on the areas, after the writers: rust/knowledge's part, not this one's. */
const RECHECKED = ["areas.file_count", "areas.checked_sha"];

/** The cache of extractions: written by the build's parse, not by these writers, so a new graph holds none. */
const PARSE_CACHE = ["parsed.blob", "parsed.lang", "parsed.extractor", "parsed.extraction", "parsed.error"];

/** An id or a time made at the moment, as SQLite's quote writes it. */
const MADE_NOW = /'(?:[0-7][0-9A-HJKMNP-TV-Z]{25}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)'/g;

/** contentsOf, with each id and time made at the moment written as a placeholder. */
function stableContentsOf(file: string, leaveOut: readonly string[] = []): Record<string, string[]> {
  return Object.fromEntries(Object.entries(contentsOf(file, leaveOut)).map(([table, rows]) => [table, rows.map((row) => row.replace(MADE_NOW, "'<made now>'"))]));
}


let scratch: string;

beforeAll(async () => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-graph-db-")));
}, 600_000);


afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

let made = 0;

/** A new graph file's path in a folder of its own that does not exist yet. */
function newGraphFile(): string {
  return path.join(scratch, `graph-${made++}`, ".code-graph", "graph.db");
}

/** A copy of the graph at `file`, its write-ahead log folded in first. */
function copyOf(file: string): string {
  const db = openSqlite(file);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const copy = newGraphFile();
  mkdirSync(path.dirname(copy), { recursive: true });
  copyFileSync(file, copy);
  return copy;
}

/** The project folder of a graph file at `<project>/.code-graph/graph.db`. */
const projectOf = (file: string): string => path.dirname(path.dirname(file));

/** The message `run` throws. */
function errorOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected an error, got none");
}

/** A new graph Rust makes. */
function newRustGraph(): string {
  const file = newGraphFile();
  native().graphDbOpen(file);
  return file;
}


/** The layers' rows the TypeScript build wrote. */
// The TypeScript build had no `marked_test`: its symbols are written with no mark.
const layerRows = (): unknown[] =>
  (JSON.parse(readFileSync(LAYER_ROWS, "utf8")) as { symbols: object[] }[]).map((rows) => ({ ...rows, symbols: rows.symbols.map((symbol) => ("data_source" in symbol ? symbol : { ...symbol, marked_test: false, default_export: false })) }));

/** A new graph holding the layers' rows the TypeScript build wrote, written through the Rust writers. */
function writtenGraph(): string {
  const file = newGraphFile();
  native().graphDbWrite(file, JSON.stringify(layerRows()));
  return file;
}

describe("a new graph", () => {
  test("made by Rust has the sqlite_master rows and pragmas of one made by TypeScript", () => {
    const rust = newGraphFile();
    const rustPragmas = JSON.parse(native().graphDbOpen(rust));
    frozen.expect("a new graph's pragmas", rustPragmas);
    expect(rustPragmas).toEqual({ user_version: GRAPH_SCHEMA_VERSION, journal_mode: "wal", foreign_keys: 1, busy_timeout: 30_000 });
    frozen.expect("a new graph's schema", schemaOf(rust));
    expect(schemaOf(rust).map((r) => r.name)).toContain("symbols_fts");
    frozen.expect("a new graph's journal mode", fileJournalMode(rust));
    // The same rows, the tests area's id and times aside.
    frozen.expect("a new graph's rows", contentsOf(rust, AREA_MADE));
    expect(contentsOf(rust, AREA_MADE).areas).toHaveLength(1);
  });

  test("the tests area is written as the program that opens the graph", () => {
    const rust = newGraphFile();
    native().graphDbOpen(rust, "tmb");
    const db = openSqlite(rust, { create: false });
    try {
      const area = db.query("SELECT id, created_by, created_at, updated_at FROM areas").get() as { id: string; created_by: string; created_at: string; updated_at: string };
      expect(area.created_by).toBe('"tmb"');
      expect(native().isId(area.id)).toBe(true);
      expect(area.created_at).toBe(new Date(Date.parse(area.created_at)).toISOString());
      expect(area.updated_at).toBe(area.created_at);
    } finally {
      db.close();
    }
  });

  test("opened again is left as it is", () => {
    const rust = newGraphFile();
    native().graphDbOpen(rust);
    const before = contentsOf(rust);
    native().graphDbOpen(rust);
    expect(contentsOf(rust)).toEqual(before);
    // The package's openGraphDb opens a graph the addon made without a change.
    const copy = copyOf(rust);
    openGraphDb(projectOf(copy), null).close();
    expect(contentsOf(copy)).toEqual(before);
  });

  test("of a newer schema is refused in the TypeScript's words", () => {
    for (const program of [undefined, "tmb"]) {
      const file = newGraphFile();
      mkdirSync(path.dirname(file), { recursive: true });
      const db = openSqlite(file);
      db.run(`PRAGMA user_version = ${GRAPH_SCHEMA_VERSION + 1}`);
      db.close();
      const refusal = errorOf(() => native().graphDbOpen(file, program)).replaceAll(file, "<file>");
      frozen.expect(`a newer graph's refusal, program ${program ?? "unnamed"}`, refusal);
      expect(refusal).toContain("<file>");
    }
  });
});

/** The sqlite_master rows of the graph at `file` that a new graph lacks, and the names of a new graph's rows it lacks. */
function schemaBeside(file: string): { added: ReturnType<typeof schemaOf>; missing: string[] } {
  const fresh = schemaOf(newRustGraph());
  const rows = schemaOf(file);
  const freshText = new Set(fresh.map((row) => JSON.stringify(row)));
  const names = new Set(rows.map((row) => `${row.type} ${row.name}`));
  return { added: rows.filter((row) => !freshText.has(JSON.stringify(row))), missing: fresh.map((row) => `${row.type} ${row.name}`).filter((name) => !names.has(name)) };
}

describe("a graph of an older schema", () => {
  test.each(OLDER_SCHEMAS)("of schema %d is upgraded by Rust to the schema and rows TypeScript upgrades it to", (version) => {
    const made = newRustGraph();
    makeOldGraph(made, version);
    const old = stableContentsOf(made);
    const rust = copyOf(made);
    frozen.expect(`schema ${version} upgraded: pragmas`, JSON.parse(native().graphDbOpen(rust)));
    // Frozen as what sets it apart from a new graph's schema, itself frozen above, to keep the file small.
    frozen.expect(`schema ${version} upgraded: schema, beside a new graph's`, schemaBeside(rust));
    // The old graph keeps its tests area, so every row is compared, its id and times as placeholders.
    const upgraded = stableContentsOf(rust);
    frozen.expect(`schema ${version} upgraded: rows`, upgraded);
    // The upgrade did rewrite the old graph's rows.
    expect(upgraded).not.toEqual(old);
    // It reaches today's tables and indexes; an added column's text is the ALTER's, not the CREATE's.
    const names = (file: string): string[] => schemaOf(file).map((r) => `${r.type} ${r.name}`);
    expect(names(rust)).toEqual(names(newRustGraph()));
  });
});

describe("a layer's rows", () => {
  test("written through the Rust writers give the contents the TypeScript build wrote, in every table", () => {
    const rust = newGraphFile();
    const ids = native().graphDbWrite(rust, JSON.stringify(layerRows()));
    const written = contentsOf(rust, [...AREA_MADE, ...RECHECKED, ...PARSE_CACHE]);
    expect(written.parsed).toEqual([]);
    for (const table of Object.keys(written)) {
      frozen.expect(`the TypeScript build's rows of ${table}`, written[table]);
    }
    frozen.expect("the TypeScript build's tables", Object.keys(written));
    // The ids the writers gave are the symbols' ids, layer by layer.
    expect(ids.flat()).toEqual(written.symbols!.map((row) => Number(row.split("|")[0])));
    // The fixture gives what the test is about: every table the writers fill holds rows.
    for (const table of ["dirs", "dirs_fts", "files", "files_fts", "symbols", "symbols_fts", "edges", "may_edges", "table_shapes", "shape_columns", "shape_foreign_keys", "layers"]) {
      expect(written[table]!.length).toBeGreaterThan(0);
    }
    const all = openSqlite(rust, { create: false });
    try {
      const count = (sql: string): number => (all.query(sql).get() as { n: number }).n;
      expect(count("SELECT count(*) AS n FROM symbols WHERE kind = 'data_source'")).toBeGreaterThan(0);
      expect(count("SELECT count(*) AS n FROM symbols WHERE unnamed = 1")).toBeGreaterThan(0);
      expect(count("SELECT count(*) AS n FROM symbols WHERE makes_objects = 1")).toBeGreaterThan(0);
      expect(count("SELECT count(*) AS n FROM edges WHERE reason = 'outside-produced'")).toBe(1);
      expect(count("SELECT count(*) AS n FROM edges WHERE call_state = 'external'")).toBeGreaterThan(0);
      expect(count("SELECT count(DISTINCT rule) AS n FROM may_edges")).toBe(2);
      expect(count("SELECT count(*) AS n FROM table_shapes WHERE reshapes = 1")).toBe(1);
      expect(count("SELECT count(*) AS n FROM files WHERE lane = 'test'")).toBeGreaterThan(0);
      expect(count("SELECT count(*) AS n FROM dirs WHERE summary_source = 'readme'")).toBeGreaterThan(0);
      expect(count("SELECT count(*) AS n FROM layers WHERE strategy_note IS NOT NULL")).toBeGreaterThan(0);
    } finally {
      all.close();
    }
  });

  test("written again replace what the layer held", () => {
    const rows = layerRows();
    const once = newGraphFile();
    native().graphDbWrite(once, JSON.stringify(rows));
    const twice = copyOf(once);
    native().graphDbWrite(twice, JSON.stringify([rows[1]]));
    const layersOf = (file: string): string[] => contentsOf(file).layers!.map((row) => row.split("|").slice(1).join("|"));
    expect(layersOf(twice)).toEqual(layersOf(once));
    expect(contentsOf(twice).files!.length).toBe(contentsOf(once).files!.length);
  });

  test("dropped by Rust leave what dropLayer leaves", () => {
    // The graph the writers wrote holds the TypeScript build's rows but its parse cache and re-check marks, which dropping a layer leaves as they are.
    const leftOut = [...AREA_MADE, ...RECHECKED, ...PARSE_CACHE];
    for (const layer of [TASK_LAYER, BASE_LAYER, "no-such-layer"]) {
      const rust = writtenGraph();
      native().graphDbDropLayer(rust, layer);
      const left = contentsOf(rust, leftOut);
      frozen.expect(`the rows left after dropping ${layer}`, { ...left, parsed: [] });
    }
  });

  test("read by Rust give the row layerRow gives", () => {
    const rust = writtenGraph();
    for (const layer of [BASE_LAYER, TASK_LAYER, "no-such-layer"]) {
      const row = JSON.parse(native().graphDbLayerRow(rust, layer));
      frozen.expect(`layerRow ${layer}`, row);
      if (layer === BASE_LAYER) expect(row).not.toBeNull();
    }
  });
});

describe("the layer helpers", () => {
  test("name the base layer and the strategies as the TypeScript does", () => {
    frozen.expect("graphDbConstants", JSON.parse(native().graphDbConstants()));
  });

  test("write and read a note column as layerNoteColumn and layerNoteText do", () => {
    const partsCases: string[][] = [[], ["one"], ["a; b", "c"], ['quote " and \\ slash', "ünïcode ✓"], [""]];
    for (const parts of partsCases) {
      const column = native().layerNoteColumn(parts);
      frozen.expect(`layerNoteColumn ${JSON.stringify(parts)}`, column);
      frozen.expect(`layerNoteText of the column of ${JSON.stringify(parts)}`, native().layerNoteText(column));
    }
    const columns: (string | null)[] = [null, "prose; with parts", "[prose that opens with a bracket", "[1, 2]", '["a", 1]', "[]", '["x"]', ""];
    for (const column of columns) {
      frozen.expect(`layerNoteText ${JSON.stringify(column)}`, native().layerNoteText(column));
    }
    expect(native().layerNoteText("[]")).toBeNull();
  });
});

describe("ids", () => {
  test("from a clock and floors have the times createIdFactory gave; random parts follow where no randomness is drawn", () => {
    type Case = { clock: number[]; floors: (string | null)[]; drawn: boolean[] };
    const cases: Case[] = [
      // Each call draws: the time moves on.
      { clock: [1, 2, 1_700_000_000_000], floors: [null, null, null], drawn: [true, true, true] },
      // One millisecond: the random part counts up from the first draw.
      { clock: [5, 5, 5], floors: [null, null, null], drawn: [true, false, false] },
      // A floor ahead of the clock: its random part counts up, then runs out and the time moves on.
      { clock: [5, 5, 5], floors: ["0000000009ZZZZZZZZZZZZZZZY", null, null], drawn: [false, true, false] },
      // A floor behind the newest id is passed over.
      { clock: [50, 50], floors: [null, "0000000001AAAAAAAAAAAAAAAA"], drawn: [true, false] },
      // The clock steps back.
      { clock: [100, 90], floors: [null, null], drawn: [true, false] },
    ];
    for (const { clock, floors, drawn } of cases) {
      const rust = native().idsAt(clock, floors);
      const name = `idsAt ${JSON.stringify({ clock, floors })}: times`;
      frozen.expect(name, rust.map((id) => id.slice(0, 10)));
      expect(rust.every((id) => native().isId(id))).toBe(true);
      expect([...rust].sort()).toEqual(rust);
      // Where nothing is drawn the id follows from the one before.
      drawn.forEach((draw, i) => {
        if (!draw && i > 0) expect(rust[i]).toBe(nextAfter(rust[i - 1]!, floors[i] ?? null));
      });
    }
  });

  test("refuse a floor that is no id and a time past the year 10889 in the TypeScript's words", () => {
    frozen.expect("idsAt refuses a floor that is no id", errorOf(() => native().idsAt([1], ["nope"])));
    frozen.expect("idsAt refuses a time past the year 10889", errorOf(() => native().idsAt([2 ** 48], [null])));
  });

  test("tell an id and its time as isId and idTime do", () => {
    const values = ["", "01M9PKG73AX05HRHK34TKGDWXY", "7ZZZZZZZZZZZZZZZZZZZZZZZZZ", "8ZZZZZZZZZZZZZZZZZZZZZZZZZ", "01m9pkg73ax05hrhk34tkgdwxy", "0000000000000000000000000I", "0000000000000000000000000", "00000000000000000000000000\n", "0000000000000000000000000ü"];
    for (const value of values) {
      const answer = native().isId(value) ? { isId: true, idTime: native().idTime(value) } : { isId: false, idTime: errorOf(() => native().idTime(value)) };
      frozen.expect(`isId and idTime ${JSON.stringify(value)}`, answer);
    }
    const id = native().newId();
    expect(native().isId(id)).toBe(true);
    expect(Math.abs(native().idTime(id) - Date.now())).toBeLessThan(60_000);
    expect(native().newId() > id).toBe(true);
  });
});

/** The id after `previous` when no randomness is drawn: `floor` when it is ahead, else `previous`, its random part one up. */
function nextAfter(previous: string, floor: string | null): string {
  const base = floor !== null && floor > previous ? floor : previous;
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const digits = [...base.slice(10)].map((c) => alphabet.indexOf(c));
  for (let i = digits.length - 1; i >= 0; i--) {
    if (digits[i]! < 31) {
      digits[i]!++;
      break;
    }
    digits[i] = 0;
  }
  return base.slice(0, 10) + digits.map((d) => alphabet[d]).join("");
}

/**
 * A summary as graph.db stores it: SQLite holds UTF-8, so the half of a surrogate pair a clip at
 * 300 UTF-16 units leaves is written as U+FFFD, the one form a Rust string can hold.
 */

describe("summaries", () => {
  const readmes: string[] = [
    "",
    "# Only a heading",
    "#Not a heading\n\nText after.",
    "####### Seven hashes\n\n## Real heading",
    "```\ncode\n```\n\n| a | b |\n\n## Fallback heading",
    "123\n\n456",
    "Line one\r\nline two\r\n\r\nNext paragraph.",
    "Old\rMac\r\rnext",
    "<!-- a\n\ncomment -->\nAfter the comment.",
    "<!-- <!-- nested --> -->Left over.",
    "[![badge](https://b/x.svg)](https://b) [![b2](y.svg)](z)\n\n![image](i.png)\n\nThe [real](https://r) text.",
    "[](empty) and [link only](x)",
    '<p align="center">\n  <img src="logo.png">\n</p>\n\nThe project.',
    "<div\n\nnot a tag> text",
    "1 < 2 and 3 > 2, <b>bold</b>, a <br/> break, <? pi ?> and a stray <a",
    "<<b>>double",
    `${"word ".repeat(80)}end`,
    `${"é".repeat(298)}😀tail`,
    `${"a".repeat(299)}😀`,
    " ﻿Spaced out　text ",
    "  \t  \n\n\t# Indented heading",
    "Ünïcödé prose — with dashes",
    "| table | row |\n|---|---|\n\nAnd prose.",
    "    \n   \n",
    `${"x".repeat(20_000)}\n\nlater`,
    `${"<b>".repeat(10)}tags`,
  ];

  test("of README texts are the text readmeSummary gives", () => {
    readmes.forEach((raw, i) => {
      frozen.expect(`readmeSummary of README case ${i}`, native().readmeSummary(raw));
    });
    expect(native().readmeSummary(readmes[10]!)).toBe("The real text.");
    // The clip that cuts a surrogate pair in two is among the cases.
    expect(readmes.some((raw) => native().readmeSummary(raw).includes("\uFFFD"))).toBe(true);
  });

  if (FROZEN_COMMIT_SKIP) console.warn(`skipped: the summaries of this repo's Markdown files in graph-db.test.ts: ${FROZEN_COMMIT_SKIP}`);
  test.skipIf(FROZEN_COMMIT_SKIP !== null)("of this repo's Markdown files at the frozen commit are the text readmeSummary and fileSummary gave", () => {
    const files = filesAtFrozenCommit(".md", ".markdown", "README");
    expect(files.length).toBeGreaterThan(10);
    const answers = files.map((file) => {
      const text = textAtFrozenCommit(file);
      return { file, readme: native().readmeSummary(text), file_summary: native().fileSummary(file, null, text) };
    });
    frozen.expect("the summaries of this repo's Markdown files", answers);
  });

  test("of files are the text fileSummary gives, from a header or a Markdown heading", () => {
    const cases: [string, string | null, string | null][] = [
      ["a.ts", "  The   header\n of a file. ", null],
      ["a.ts", "", "# Heading"],
      ["a.ts", null, "# Heading"],
      ["notes.MD", null, "# Heading\n\nProse."],
      ["notes.markdown", null, "## Only"],
      ["notes.md", "Header wins", "# Heading"],
      ["notes.md", null, null],
      ["notes.mdx", null, "# Heading"],
      ["a.py", "x".repeat(400), null],
    ];
    for (const [file, doc, text] of cases) {
      frozen.expect(`fileSummary ${JSON.stringify([file, doc, text])}`, native().fileSummary(file, doc, text));
    }
  });

  test("know a README by its name as isReadme does", () => {
    const paths = ["README", "README.md", "readme.markdown", "docs/ReadMe.txt", "a/b/README.rst", "README.html", "READMEX", "docs/readme/x.md", "readme.", "xREADME.md", "README.MD"];
    frozen.expect("isReadme", paths.map((file) => native().isReadme(file)));
    expect(paths.filter((file) => native().isReadme(file))).toEqual(["README", "README.md", "readme.markdown", "docs/ReadMe.txt", "a/b/README.rst", "README.MD"]);
  });
});
