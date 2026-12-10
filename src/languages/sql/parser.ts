// The SQL parser code-graph carries (CODE_GRAPH.md, "Data sources"): sqlparser-rs, built from its source
// at a pinned version into sql-tables.wasm by scripts/build-sql-parser.ts (the crate is in
// parser/). It is carried as a file of the program (`with { type: "file" }`) and loaded the first
// time a text is read, so a repo with no SQL never loads it and no command starts slower for it.
import { readFileSync } from "node:fs";
import wasmFile from "./sql-tables.wasm" with { type: "file" };

/** Where a statement reads or writes: a table by name, or the store alone. */
export type SqlPlace = { to: "table"; name: string } | { to: "store" };

/**
 * One table a statement reads or writes. `creates` is on a write whose statement creates the table it
 * names (`CREATE TABLE`, `CREATE VIEW`, `CREATE MATERIALIZED VIEW`, `CREATE VIRTUAL TABLE`), as the
 * parsed statement says.
 */
export type SqlRef = { op: "read" | "write"; creates?: true; at: SqlPlace };

/**
 * Code that runs in the store, as a statement creates it: a trigger, a function or a procedure, by
 * its name as written (the last part), with the table a trigger fires on and the tables its body
 * reads and writes.
 */
export type SqlRoutine = { kind: "trigger" | "function" | "procedure"; name: string; on: SqlPlace | null; refs: SqlRef[] };

/**
 * One column of a table's shape: its name in lower case, its type as the dialect prints it (empty
 * when the statement gives none, as SQLite allows), whether it says NOT NULL, and whether it is part
 * of the primary key, by a column option or a table-level PRIMARY KEY.
 */
export type SqlColumn = { name: string; type: string; notnull: boolean; primary: boolean };

/**
 * A foreign key, from a column-level REFERENCES or a table-level FOREIGN KEY: its own columns, the
 * table it references (the last part of its name, as a ref names a table) and the columns it
 * references there, empty when the statement names none.
 */
export type SqlForeignKey = { columns: string[]; table: string; referred: string[] };

/**
 * What a statement states about a table's shape. A `CREATE TABLE` with a column list gives the
 * table's columns in order and its foreign keys. An `ALTER TABLE` gives the columns and foreign keys
 * it adds, and `reshapes` when it also changes the table in a way not given: it drops, renames or
 * retypes a column, drops or renames a constraint, renames the table, or adds a primary key over
 * columns it does not add.
 */
export type SqlShape =
  | { op: "create"; table: string; columns: SqlColumn[]; foreign: SqlForeignKey[] }
  | { op: "alter"; table: string; columns: SqlColumn[]; foreign: SqlForeignKey[]; reshapes: boolean };

/**
 * One statement of a text, its lines counted from the text's first line as 1, and where its text is:
 * `text.slice(from, to)`, offsets in UTF-16 code units, without the `;` that ends it.
 */
export type SqlStatement = {
  line: number;
  end: number;
  from: number;
  to: number;
  /**
   * Whether its text is separated by GO or `/` lines, as the caller said or as worked out from the
   * text: then a routine runs to the next such line, and its body's `;` end nothing.
   */
  separated: boolean;
  /** False when no dialect parses it, or two that parse it name different tables. */
  read: boolean;
  /** How many dialects the parser tried. */
  of: number;
  /** How many of them parsed it, when it was read. */
  parsed?: number;
  /** Whether the general dialect parsed it, when it was read. */
  general?: boolean;
  /**
   * Whether it is complete, when it was read: false for a DELETE with no FROM keyword and no WHERE,
   * a CREATE TABLE with no column list, query, LIKE or CLONE, and a COPY to or from an unquoted file
   * name, the shapes a label in a string of code may take ("Delete row"). A string of code drops
   * such a statement; an .sql file reads it as any other.
   */
  complete?: boolean;
  refs?: SqlRef[];
  /** The code that runs in the store the statement creates, when it was read. */
  routines?: SqlRoutine[];
  /**
   * When it was read: the table's shape it states, when every dialect that parses it gives the same
   * one. Absent for a CREATE TABLE with no column list (`AS SELECT`, `LIKE`, `CLONE`), a view, an
   * ALTER TABLE that adds and reshapes nothing, every other statement, and one whose table, column
   * or type holds the hole.
   */
  shape?: SqlShape;
  /**
   * When it was not read: the code that runs in the store its head says it creates (`CREATE`, the
   * kind, the name), with no tables, since its body is unknown.
   */
  head?: SqlRoutine;
};

type Exports = {
  memory: WebAssembly.Memory;
  block_alloc(len: number): number;
  block_free(ptr: number, len: number): void;
  analyze_json(text: number, textLen: number, hole: number, holeLen: number, separated: number): number;
};

/** The parser's WebAssembly instance, loaded on first use and dropped after a trap. */
class SqlParserInstance {
  private loaded: Exports | null = null;

  get(): Exports {
    if (this.loaded === null) {
      const module = new WebAssembly.Module(readFileSync(wasmFile as unknown as string));
      this.loaded = new WebAssembly.Instance(module, {}).exports as unknown as Exports;
    }
    return this.loaded;
  }

  reset(): void {
    this.loaded = null;
  }
}

const sqlParser = new SqlParserInstance();

function put(wasm: Exports, bytes: Uint8Array): number {
  const at = wasm.block_alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes);
  return at;
}

/**
 * The statements of `text` and the tables each reads and writes. `hole` is the word a caller put
 * where code interpolates a value: a name holding it is not stated. `separated` says whether the
 * text is separated by GO or `/` lines, for a statement cut out of a text that is; left out, it is
 * worked out from the text. A text the parser stops on (a trap) is one statement not read, and the
 * parser is loaded anew for the next text.
 */
export function readSql(text: string, hole: string, separated?: boolean): SqlStatement[] {
  const wasm = sqlParser.get();
  const encoder = new TextEncoder();
  const textBytes = encoder.encode(text);
  const holeBytes = encoder.encode(hole);
  let textAt = 0;
  let holeAt = 0;
  try {
    textAt = put(wasm, textBytes);
    holeAt = put(wasm, holeBytes);
    const answer = wasm.analyze_json(textAt, textBytes.length, holeAt, holeBytes.length, separated === undefined ? -1 : Number(separated));
    const length = new DataView(wasm.memory.buffer).getUint32(answer, true);
    const json = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, answer + 4, length));
    wasm.block_free(answer, length + 4);
    wasm.block_free(textAt, textBytes.length);
    wasm.block_free(holeAt, holeBytes.length);
    return JSON.parse(json) as SqlStatement[];
  } catch {
    sqlParser.reset();
    return [{ line: 1, end: text.split("\n").length, from: 0, to: text.length, separated: separated ?? false, read: false, of: 0 }];
  }
}
