// The parity of graph.db's writing side in Rust with the TypeScript (docs/RUST_MIGRATION.md, "Step 2:
// the build, by name"; the SQLite schema in src/database/db.ts is the contract between the halves):
// a graph made by either one has the same sqlite_master rows and pragmas; a graph of every older
// schema is upgraded by either one to the same schema and rows; the rows a TypeScript build wrote,
// written again through the Rust writers into a new graph, give the same contents in every table;
// dropping a layer and reading its row agree; the layer helpers, the ids of src/id.ts and the
// summaries of src/summary.ts answer alike. The build is today's TypeScript indexer, with
// rust-analyzer's adapter answering on a stand-in rust-analyzer on PATH, so the graph holds
// resolved, external and unresolved calls with reasons, calls with several targets and may edges.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import {
  BASE_LAYER,
  dropLayer,
  GRAPH_SCHEMA_VERSION,
  graphDbPath,
  layerNoteColumn,
  layerNoteText,
  layerRow,
  NAME_BASED,
  newerGraphRefusal,
  openGraphDb,
  RESOLUTION_STRATEGIES,
  TYPE_BASED,
  taskLayer,
} from "../../../src/database/index.ts";
import { createIdFactory, idTime, isId } from "../../../src/id.ts";
import type { OpenedTool, ToolAnswer } from "../../../src/languages/contract.ts";
import { rustAnalyzer } from "../../../src/languages/rust/tool.ts";
import { fileSummary, isReadme, readmeSummary } from "../../../src/summary.ts";
import { restoreEnv, setEnv } from "../../lib/env.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { contentsOf, fileJournalMode, layerRowsOf, makeOldGraph, native, OLDER_SCHEMAS, pragmasOf, schemaOf } from "./graph-db.ts";
import { ensureNativeAddon, expectSameAnswer, ROOT, trackedFiles } from "./parity.ts";

setDefaultTimeout(120_000);

const TASK_LAYER = taskLayer("01TASK");

/** The tests area's id and times: made at random and at the moment, so two new graphs differ in them alone. */
const AREA_MADE = ["areas.id", "areas.created_at", "areas.updated_at"];

/** What a build's knowledge recheck writes on the areas, after the writers: rust/knowledge's part, not this one's. */
const RECHECKED = ["areas.file_count", "areas.checked_sha"];

/** The cache of extractions: written by the build's parse, not by these writers, so a new graph holds none. */
const PARSE_CACHE = ["parsed.blob", "parsed.lang", "parsed.extractor", "parsed.extraction", "parsed.error"];

const LIB = [
  "pub fn walk(n: u32) -> u32 {",
  "    held(n) + dyn_call(n) + plain(n) + outside(n) + many(n) + maybe(n) + walk(n - 1)",
  "}",
  "pub fn many(n: u32) -> u32 { n }",
  "pub fn maybe(n: u32) -> u32 { n }",
  "pub struct Tray { pub size: u32 }",
  "impl Tray {",
  "    pub fn new() -> Tray { Tray { size: 0 } }",
  "}",
  "",
].join("\n");

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "README.md": "# Orchard\n\n[![ci](https://x/ci.svg)](https://x)\n\nAn orchard of **trees**, for the [graph](https://g).\n",
  "Cargo.toml": '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n',
  "src/lib.rs": LIB,
  "src/store.ts": [
    "// The store of trays, written through SQL.",
    "declare const db: { run(s: string): unknown };",
    "export class Store {",
    "  clear() {",
    '    return db.run("DELETE FROM trays");',
    "  }",
    "  load() {",
    "    return [1, 2].map((n) => this.clear() && n);",
    "  }",
    "}",
    "export const shelf = new Store();",
    "",
  ].join("\n"),
  "src/sub/README": "Sub folder notes.\n",
  "src/sub/deep/notes.md": "# Notes on trays\n",
  "db/schema.sql": [
    "CREATE TABLE trays (id INTEGER PRIMARY KEY, size INTEGER NOT NULL);",
    "CREATE TABLE lids (id INTEGER, tray_id INTEGER REFERENCES trays(id), FOREIGN KEY (id, tray_id) REFERENCES pairs (a, b));",
    "ALTER TABLE lids DROP COLUMN id;",
    "",
  ].join("\n"),
  "tests/store.test.ts": 'import { shelf } from "../src/store";\nexport function check() { return shelf.load(); }\n',
  "scripts/tool.rb": "def tool\n  1\nend\n",
  "dist/bundle.js": "console.log(1);\n",
};

let scratch: string;
let bin: string;
let project: string;
let typeScriptGraph: string;
const realOpen = rustAnalyzer.open;

beforeAll(async () => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-graph-db-")));
  bin = path.join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "rust-analyzer"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'rust-analyzer 1.95.0 (fake 2026-01-01)'; exit 0; fi\nexit 1\n");
  chmodSync(path.join(bin, "rust-analyzer"), 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  const opened: OpenedTool = {
    answer(input) {
      const node = (name: string): number => input.nodes.findIndex((n) => n.name === name);
      const answers: Record<string, ToolAnswer> = {
        held: { state: "unresolved", reason: "indirect" },
        dyn_call: { state: "unresolved", reason: "outside-produced" },
        plain: { state: "unresolved" },
        outside: { state: "external" },
        many: { nodes: [node("many"), node("maybe")] },
        maybe: { state: "unresolved", may: [{ rule: "trait-impls", nodes: [node("maybe"), node("many")] }, { rule: "overrides", nodes: [node("many")] }] },
        walk: { nodes: [node("walk")] },
      };
      return input.calls.map((c) => answers[c.name] ?? { state: "unresolved" });
    },
  };
  rustAnalyzer.open = () => opened;
  project = path.join(scratch, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  const base = commitFiles(project, FILES);
  const task = commitFiles(project, { "src/extra.ts": "/** Extra trays. */\nexport function extra() { return 1; }\n", "db/schema.sql": "CREATE TABLE trays (id INTEGER);\n" }, "second");
  const db = openGraphDb(project, null);
  try {
    await buildLayer(db, project, base, BASE_LAYER, { force: true, strategy: TYPE_BASED });
    await buildLayer(db, project, task, TASK_LAYER, { force: true, strategy: NAME_BASED });
  } finally {
    db.close();
  }
  typeScriptGraph = graphDbPath(project);
}, 600_000);

afterAll(() => {
  rustAnalyzer.open = realOpen;
  restoreEnv();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

let made = 0;

/** A new graph file's path in a folder of its own that does not exist yet. */
function newGraphFile(): string {
  return path.join(scratch, `graph-${made++}`, ".code-graph", "graph.db");
}

/** A copy of the graph at `file`, its write-ahead log folded in first. */
function copyOf(file: string): string {
  const db = new Database(file);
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

describe("a new graph", () => {
  test("made by Rust has the sqlite_master rows and pragmas of one made by TypeScript", () => {
    const typeScript = newGraphFile();
    const db = openGraphDb(projectOf(typeScript), null);
    let typeScriptPragmas;
    try {
      typeScriptPragmas = pragmasOf(db);
    } finally {
      db.close();
    }
    const rust = newGraphFile();
    const rustPragmas = JSON.parse(native().graphDbOpen(rust));
    expectSameAnswer(rustPragmas, typeScriptPragmas);
    expect(rustPragmas).toEqual({ user_version: GRAPH_SCHEMA_VERSION, journal_mode: "wal", foreign_keys: 1, busy_timeout: 30_000 });
    expect(schemaOf(rust)).toEqual(schemaOf(typeScript));
    expect(schemaOf(rust).map((r) => r.name)).toContain("symbols_fts");
    expect(fileJournalMode(rust)).toBe(fileJournalMode(typeScript));
    // The same rows, the tests area's id and times aside.
    expect(contentsOf(rust, AREA_MADE)).toEqual(contentsOf(typeScript, AREA_MADE));
    expect(contentsOf(rust, AREA_MADE).areas).toHaveLength(1);
  });

  test("the tests area is written as the program that opens the graph", () => {
    const rust = newGraphFile();
    native().graphDbOpen(rust, "tmb");
    const db = new Database(rust, { create: false });
    try {
      const area = db.query("SELECT id, created_by, created_at, updated_at FROM areas").get() as { id: string; created_by: string; created_at: string; updated_at: string };
      expect(area.created_by).toBe('"tmb"');
      expect(isId(area.id)).toBe(true);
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
    // A graph TypeScript made opens in Rust without a change, and the other way round.
    const typeScript = copyOf(rust);
    openGraphDb(projectOf(typeScript), null).close();
    expect(contentsOf(typeScript)).toEqual(before);
  });

  test("of a newer schema is refused in the TypeScript's words", () => {
    for (const program of [undefined, "tmb"]) {
      const file = newGraphFile();
      mkdirSync(path.dirname(file), { recursive: true });
      const db = new Database(file);
      db.run(`PRAGMA user_version = ${GRAPH_SCHEMA_VERSION + 1}`);
      db.close();
      const expected = errorOf(() => openGraphDb(projectOf(file), null, program === undefined ? {} : { program }));
      expect(expected).toBe(newerGraphRefusal(file, GRAPH_SCHEMA_VERSION + 1, program));
      expect(errorOf(() => native().graphDbOpen(file, program))).toBe(expected);
    }
  });
});

describe("a graph of an older schema", () => {
  test.each(OLDER_SCHEMAS)("of schema %d is upgraded by Rust to the schema and rows TypeScript upgrades it to", (version) => {
    const made = newGraphFile();
    openGraphDb(projectOf(made), null).close();
    makeOldGraph(made, version);
    const old = contentsOf(made);
    const typeScript = copyOf(made);
    const rust = copyOf(made);
    const db = openGraphDb(projectOf(typeScript), null);
    let typeScriptPragmas;
    try {
      typeScriptPragmas = pragmasOf(db);
    } finally {
      db.close();
    }
    expectSameAnswer(JSON.parse(native().graphDbOpen(rust)), typeScriptPragmas);
    expect(schemaOf(rust)).toEqual(schemaOf(typeScript));
    // The old graph keeps its tests area, so every row is compared, its id and times included.
    expect(contentsOf(rust)).toEqual(contentsOf(typeScript));
    // The upgrade did rewrite the old graph's rows.
    expect(contentsOf(typeScript)).not.toEqual(old);
    // It reaches today's tables and indexes; an added column's text is the ALTER's, not the CREATE's.
    const names = (file: string): string[] => schemaOf(file).map((r) => `${r.type} ${r.name}`);
    expect(names(rust)).toEqual(names(newGraphOfToday()));
  });
});

/** A graph TypeScript makes new today. */
function newGraphOfToday(): string {
  const file = newGraphFile();
  openGraphDb(projectOf(file), null).close();
  return file;
}

describe("a layer's rows", () => {
  test("written through the Rust writers give the contents the TypeScript build wrote, in every table", () => {
    const db = new Database(typeScriptGraph, { create: false });
    let rows;
    try {
      rows = [layerRowsOf(db, BASE_LAYER), layerRowsOf(db, TASK_LAYER)];
    } finally {
      db.close();
    }
    const rust = newGraphFile();
    const ids = native().graphDbWrite(rust, JSON.stringify(rows));
    const expected = contentsOf(typeScriptGraph, [...AREA_MADE, ...RECHECKED, ...PARSE_CACHE]);
    const written = contentsOf(rust, [...AREA_MADE, ...RECHECKED, ...PARSE_CACHE]);
    expect({ ...written, parsed: [] }).toEqual({ ...expected, parsed: [] });
    expect(written).toEqual({ ...expected, parsed: [] });
    // The ids the writers gave are the symbols' ids, layer by layer.
    expect(ids.flat()).toEqual(expected.symbols!.map((row) => Number(row.split("|")[0])));
    // The fixture gives what the test is about: every table the writers fill holds rows.
    for (const table of ["dirs", "dirs_fts", "files", "files_fts", "symbols", "symbols_fts", "edges", "may_edges", "table_shapes", "shape_columns", "shape_foreign_keys", "layers"]) {
      expect(written[table]!.length).toBeGreaterThan(0);
    }
    const all = new Database(rust, { create: false });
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
    const db = new Database(typeScriptGraph, { create: false });
    let rows;
    try {
      rows = [layerRowsOf(db, BASE_LAYER), layerRowsOf(db, TASK_LAYER)];
    } finally {
      db.close();
    }
    const once = newGraphFile();
    native().graphDbWrite(once, JSON.stringify(rows));
    const twice = copyOf(once);
    native().graphDbWrite(twice, JSON.stringify([rows[1]]));
    const layersOf = (file: string): string[] => contentsOf(file).layers!.map((row) => row.split("|").slice(1).join("|"));
    expect(layersOf(twice)).toEqual(layersOf(once));
    expect(contentsOf(twice).files!.length).toBe(contentsOf(once).files!.length);
  });

  test("dropped by Rust leave what dropLayer leaves", () => {
    for (const layer of [TASK_LAYER, BASE_LAYER, "no-such-layer"]) {
      const typeScript = copyOf(typeScriptGraph);
      const rust = copyOf(typeScriptGraph);
      const db = openGraphDb(projectOf(typeScript), null);
      try {
        dropLayer(db, layer);
      } finally {
        db.close();
      }
      native().graphDbDropLayer(rust, layer);
      expect(contentsOf(rust)).toEqual(contentsOf(typeScript));
    }
  });

  test("read by Rust give the row layerRow gives", () => {
    const db = openGraphDb(project, null);
    try {
      for (const layer of [BASE_LAYER, TASK_LAYER, "no-such-layer"]) {
        expectSameAnswer(JSON.parse(native().graphDbLayerRow(typeScriptGraph, layer)), layerRow(db, layer));
      }
      expect(layerRow(db, BASE_LAYER)).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("the layer helpers", () => {
  test("name the base layer and the strategies as the TypeScript does", () => {
    expectSameAnswer(JSON.parse(native().graphDbConstants()), {
      schemaVersion: GRAPH_SCHEMA_VERSION,
      baseLayer: BASE_LAYER,
      nameBased: NAME_BASED,
      typeBased: TYPE_BASED,
      strategies: [...RESOLUTION_STRATEGIES],
    });
  });

  test("write and read a note column as layerNoteColumn and layerNoteText do", () => {
    const partsCases: string[][] = [[], ["one"], ["a; b", "c"], ['quote " and \\ slash', "ünïcode ✓"], [""]];
    for (const parts of partsCases) {
      expect(native().layerNoteColumn(parts)).toBe(layerNoteColumn(parts));
      expect(native().layerNoteText(layerNoteColumn(parts))).toBe(layerNoteText(layerNoteColumn(parts)));
    }
    const columns: (string | null)[] = [null, "prose; with parts", "[prose that opens with a bracket", "[1, 2]", '["a", 1]', "[]", '["x"]', ""];
    for (const column of columns) expect(native().layerNoteText(column)).toBe(layerNoteText(column));
    expect(layerNoteText("[]")).toBeNull();
  });
});

describe("ids", () => {
  test("from a clock and floors are the ids createIdFactory makes, time and all; random parts alike where no randomness is drawn", () => {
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
      const times = [...clock];
      const typeScript = createIdFactory(() => times.shift()!);
      const expected = floors.map((floor) => typeScript(floor ?? undefined));
      const rust = native().idsAt(clock, floors);
      expect(rust.map((id) => id.slice(0, 10))).toEqual(expected.map((id) => id.slice(0, 10)));
      expect(rust.every(isId)).toBe(true);
      expect([...rust].sort()).toEqual(rust);
      // Where nothing is drawn the id follows from the one before, the same in both.
      drawn.forEach((draw, i) => {
        if (!draw && i > 0) expect(rust[i]).toBe(nextAfter(rust[i - 1]!, floors[i] ?? null));
        if (!draw) expect(expected[i]).toBe(nextAfter(i === 0 ? "" : expected[i - 1]!, floors[i] ?? null));
      });
    }
  });

  test("refuse a floor that is no id and a time past the year 10889 in the TypeScript's words", () => {
    const typeScriptError = (clock: number, floor?: string): string => errorOf(() => createIdFactory(() => clock)(floor));
    expect(errorOf(() => native().idsAt([1], ["nope"]))).toBe(typeScriptError(1, "nope"));
    expect(errorOf(() => native().idsAt([2 ** 48], [null]))).toBe(typeScriptError(2 ** 48));
  });

  test("tell an id and its time as isId and idTime do", () => {
    const values = ["", "01M9PKG73AX05HRHK34TKGDWXY", "7ZZZZZZZZZZZZZZZZZZZZZZZZZ", "8ZZZZZZZZZZZZZZZZZZZZZZZZZ", "01m9pkg73ax05hrhk34tkgdwxy", "0000000000000000000000000I", "0000000000000000000000000", "00000000000000000000000000\n", "0000000000000000000000000ü"];
    for (const value of values) {
      expect(native().isId(value)).toBe(isId(value));
      if (isId(value)) expect(native().idTime(value)).toBe(idTime(value));
      else expect(errorOf(() => native().idTime(value))).toBe(errorOf(() => idTime(value)));
    }
    const id = native().newId();
    expect(isId(id)).toBe(true);
    expect(Math.abs(idTime(id) - Date.now())).toBeLessThan(60_000);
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
const stored = (summary: string): string => summary.toWellFormed();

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
    for (const raw of readmes) expect(native().readmeSummary(raw)).toBe(stored(readmeSummary(raw)));
    expect(readmeSummary(readmes[10]!)).toBe("The real text.");
    // The clip that cuts a surrogate pair in two is among the cases.
    expect(readmes.some((raw) => readmeSummary(raw) !== stored(readmeSummary(raw)))).toBe(true);
  });

  test("of this repo's Markdown files are the text readmeSummary and fileSummary give", () => {
    const files = trackedFiles(".md", ".markdown", "README");
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = readFileSync(path.join(ROOT, file), "utf8");
      expect(native().readmeSummary(text)).toBe(stored(readmeSummary(text)));
      expect(native().fileSummary(file, null, text)).toBe(stored(fileSummary(file, null, text)));
    }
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
    for (const [file, doc, text] of cases) expect(native().fileSummary(file, doc, text)).toBe(stored(fileSummary(file, doc, text)));
  });

  test("know a README by its name as isReadme does", () => {
    const paths = ["README", "README.md", "readme.markdown", "docs/ReadMe.txt", "a/b/README.rst", "README.html", "READMEX", "docs/readme/x.md", "readme.", "xREADME.md", "README.MD"];
    for (const file of paths) expect(native().isReadme(file)).toBe(isReadme(file));
    expect(paths.filter(isReadme)).toEqual(["README", "README.md", "readme.markdown", "docs/ReadMe.txt", "a/b/README.rst", "README.MD"]);
  });
});
